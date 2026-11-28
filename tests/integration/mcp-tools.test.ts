import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyOAuthState } from "@/lib/oauth-state";
import { prisma } from "@/lib/prisma";
import { createAccount, createProject, hasTestDb, resetDb } from "../helpers/db";
import { installFicMock } from "../helpers/fic-mock";
import { mcpClient, mintAccessToken } from "../helpers/mcp";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

const READ = ["list_fic_accounts", "list_fic_companies", "get_company", "get_fic_options", "list_invoices", "get_invoice"];
const WRITE = ["start_fic_connection", "rename_fic_account", "update_company"];
const CONFIRM = ["disconnect_fic_account", "remove_fic_account", "remove_company", "retry_invoice", "confirm_not_in_fic", "delete_invoice"];

describe.skipIf(!hasTestDb)("MCP tools: Fatture in Cloud, companies, invoices (integration)", () => {
  let client: Client | null = null;

  beforeEach(resetDb);
  afterEach(async () => {
    await client?.close();
    client = null;
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  async function connect(): Promise<Client> {
    client = await mcpClient(await mintAccessToken());
    return client;
  }

  async function invoiceRow(projectId: string, data: Record<string, unknown> = {}) {
    return prisma.invoice.create({
      data: {
        projectId,
        idempotencyKey: `k-${Math.random()}`,
        status: "ISSUED",
        customerCategory: "IT_PRIVATE",
        amountCents: 1000,
        description: "x",
        requestPayload: {},
        dryRun: false,
        ...data,
      } as Parameters<typeof prisma.invoice.create>[0]["data"],
    });
  }

  it("returns a Fatture in Cloud failure on list_fic_companies as a readable tool error", async () => {
    installFicMock({ failCompaniesWith: 503 });
    try {
      const account = await createAccount();
      const c = await connect();
      const res = await call(c, "list_fic_companies", { accountId: account.id });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).not.toBe("Internal error");
      expect(res.content[0].text.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns readable text for notice-code service errors", async () => {
    const { project } = await createProject();
    const c = await connect();
    const unknown = await call(c, "select_project_company", { projectId: project.id, companyId: "missing" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toBe("Pick one of the listed companies.");
    const start = await call(c, "start_fic_connection", { accountId: "missing" });
    expect(start.isError).toBe(true);
    expect(start.content[0].text).toContain("no longer exists here");
  });

  it("lists every tool with the annotations of its kind", async () => {
    const c = await connect();
    const byName = new Map((await c.listTools()).tools.map((t) => [t.name, t]));
    for (const name of [...READ, ...WRITE, ...CONFIRM]) expect(byName.has(name), name).toBe(true);
    for (const name of READ) expect(byName.get(name)!.annotations?.readOnlyHint, name).toBe(true);
    for (const name of WRITE) {
      expect(byName.get(name)!._meta?.["anthropic/requiresUserInteraction"], name).toBeUndefined();
      expect(byName.get(name)!.annotations?.readOnlyHint, name).toBe(false);
    }
    for (const name of CONFIRM) {
      expect(byName.get(name)!._meta?.["anthropic/requiresUserInteraction"], name).toBe(true);
      expect(byName.get(name)!.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it("start_fic_connection returns the authorize URL with a verifiable state", async () => {
    const c = await connect();
    const account = await createAccount();
    const res = await call(c, "start_fic_connection", { accountId: account.id });
    expect(res.isError).toBeFalsy();
    const body = res.structuredContent as { url: string; instructions: string };
    expect(body.instructions).toBe(
      "Open this link in a browser where you are signed in to the panel, authorize, then tell me when you are done.",
    );
    const url = new URL(body.url);
    expect(url.pathname).toBe("/oauth/authorize");
    expect(verifyOAuthState(url.searchParams.get("state"))).toEqual({ accountId: account.id });
  });

  it("lists and renames FIC accounts", async () => {
    const c = await connect();
    await createProject();
    const list = await call(c, "list_fic_accounts");
    const accounts = (list.structuredContent as { accounts: { id: string; companies: unknown[] }[] }).accounts;
    expect(accounts).toHaveLength(1);
    expect(list.content[0].text).not.toContain("Enc");
    await call(c, "rename_fic_account", { accountId: accounts[0].id, label: "Renamed" });
    expect((await prisma.ficAccount.findUniqueOrThrow({ where: { id: accounts[0].id } })).label).toBe("Renamed");
  });

  it("update_company changes only the given fields", async () => {
    const c = await connect();
    const { project } = await createProject();
    const before = await prisma.company.findUniqueOrThrow({ where: { id: project.companyId! } });
    const res = await call(c, "update_company", { companyId: before.id, numeration: "/A" });
    expect(res.isError).toBeFalsy();
    const after = await prisma.company.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.numeration).toBe("/A");
    expect({ ...after, numeration: null, updatedAt: null }).toEqual({ ...before, numeration: null, updatedAt: null });
    const got = await call(c, "get_company", { companyId: before.id });
    expect(got.structuredContent).toMatchObject({ id: before.id, settings: { numeration: "/A" } });
  });

  it("remove_company refuses a company in use", async () => {
    const c = await connect();
    const { project } = await createProject();
    const res = await call(c, "remove_company", { companyId: project.companyId });
    expect(res.isError).toBe(true);
  });

  it("delete_invoice refuses an invoice sent to SDI", async () => {
    const c = await connect();
    const { project } = await createProject();
    const sent = await invoiceRow(project.id, { sdiSentAt: new Date() });
    const res = await call(c, "delete_invoice", { invoiceId: sent.id });
    expect(res.isError).toBe(true);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: sent.id } })).status).toBe("ISSUED");
  });

  it("list_invoices filters by status and get_invoice reads one", async () => {
    const c = await connect();
    const { project } = await createProject();
    await invoiceRow(project.id);
    const failed = await invoiceRow(project.id, { status: "FAILED" });
    const res = await call(c, "list_invoices", { status: "FAILED" });
    const body = res.structuredContent as { invoices: { id: string; status: string }[] };
    expect(body.invoices.map((i) => i.id)).toEqual([failed.id]);
    const bad = await call(c, "list_invoices", { from: "28/11/2026" });
    expect(bad.isError).toBe(true);
    const one = await call(c, "get_invoice", { invoiceId: failed.id });
    expect(one.structuredContent).toMatchObject({ id: failed.id, status: "FAILED" });
    expect((await call(c, "get_invoice", { invoiceId: "nope" })).isError).toBe(true);
  });
});

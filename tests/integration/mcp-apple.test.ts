import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPLE_DISTRIBUTION_INTERNATIONAL } from "@/lib/appstore/payload";
import { encrypt } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import { hasTestDb, resetDb } from "../helpers/db";
import { MCP_URL, mcpClient, mcpFetch, mintAccessToken } from "../helpers/mcp";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

const READ = ["list_apple_accounts", "get_apple_account", "get_apple_key_upload_link", "get_security_status"];
const WRITE = [
  "save_apple_account",
  "set_apple_account_dry_run",
  "check_apple_account",
  "discover_apple_products",
  "assign_apple_products",
  "set_apple_report_dismissed",
];
const CONFIRM = ["set_apple_account_live", "issue_apple_invoice", "remove_apple_account", "revoke_connected_app"];

const SETTINGS = {
  label: "Apple",
  issuerId: "issuer-1",
  keyId: "KEY123",
  vendorNumber: "93804615",
  itemName: "Sales",
  eiPaymentMethod: "MP05",
  customer: { ...APPLE_DISTRIBUTION_INTERNATIONAL },
};

describe.skipIf(!hasTestDb)("MCP tools: Apple and security (integration)", () => {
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

  async function connect(token?: string): Promise<Client> {
    client = await mcpClient(token ?? (await mintAccessToken()));
    return client;
  }

  function account(data: Record<string, unknown> = {}) {
    return prisma.appleAccount.create({
      data: {
        label: "Apple",
        issuerId: "issuer-1",
        keyId: "KEY123",
        privateKeyEnc: encrypt("-----BEGIN PRIVATE KEY-----secret-----END PRIVATE KEY-----"),
        vendorNumber: "93804615",
        customer: { ...APPLE_DISTRIBUTION_INTERNATIONAL },
        nextPeriod: "2026-11",
        ...data,
      },
    });
  }

  it("annotates tools by kind", async () => {
    const c = await connect();
    const byName = new Map((await c.listTools()).tools.map((t) => [t.name, t]));
    for (const n of READ) expect(byName.get(n)!.annotations?.readOnlyHint, n).toBe(true);
    for (const n of WRITE) {
      expect(byName.get(n)!._meta?.["anthropic/requiresUserInteraction"], n).toBeUndefined();
      expect(byName.get(n)!.annotations?.destructiveHint, n).toBeUndefined();
    }
    for (const n of CONFIRM) {
      expect(byName.get(n)!._meta?.["anthropic/requiresUserInteraction"], n).toBe(true);
      expect(byName.get(n)!.annotations?.destructiveHint, n).toBe(true);
    }
    const saveProps = Object.keys((byName.get("save_apple_account")!.inputSchema.properties ?? {}) as object);
    expect(saveProps).toContain("appleAccountId");
    expect(saveProps).toContain("privateKey");
    expect(saveProps).not.toContain("dryRun");
    expect(byName.get("save_apple_account")!.description).toContain("get_apple_key_upload_link");
    expect(byName.get("issue_apple_invoice")!.description).toContain("cents");
  });

  it("refuses to create an account without a key, and returns the upload link", async () => {
    const c = await connect();
    const res = await call(c, "save_apple_account", SETTINGS);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("private key");
    expect(await prisma.appleAccount.count()).toBe(0);

    const link = await call(c, "get_apple_key_upload_link");
    expect(link.structuredContent).toEqual({ url: "http://localhost:3000/admin/apple/new" });
    const existing = await account();
    const link2 = await call(c, "get_apple_key_upload_link", { appleAccountId: existing.id });
    expect(link2.structuredContent).toEqual({ url: `http://localhost:3000/admin/apple/${existing.id}` });
  });

  it("lists and reads accounts without the private key, and toggles dry run", async () => {
    const acc = await account({ dryRun: true });
    const c = await connect();
    const list = await call(c, "list_apple_accounts");
    expect(list.content[0].text).toContain(acc.id);
    const detail = await call(c, "get_apple_account", { appleAccountId: acc.id });
    expect(detail.isError).toBeFalsy();
    expect(detail.content[0].text).not.toContain("secret");
    expect(detail.content[0].text).not.toContain("privateKeyEnc");
    const live = await call(c, "set_apple_account_live", { appleAccountId: acc.id });
    expect(live.structuredContent).toMatchObject({ dryRun: false });
    const dry = await call(c, "set_apple_account_dry_run", { appleAccountId: acc.id });
    expect(dry.structuredContent).toMatchObject({ dryRun: true });
    expect((await call(c, "get_apple_account", { appleAccountId: "nope" })).isError).toBe(true);
  });

  it("dismisses a report and removes an account", async () => {
    const acc = await account();
    const rep = await prisma.appStoreReport.create({ data: { accountId: acc.id, period: "2026-11", periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31"), lines: [], estimatedCents: 0 } });
    const c = await connect();
    await call(c, "set_apple_report_dismissed", { appleAccountId: acc.id, reportId: rep.id, dismissed: true });
    expect((await prisma.appStoreReport.findUniqueOrThrow({ where: { id: rep.id } })).status).toBe("DISMISSED");
    const removed = await call(c, "remove_apple_account", { appleAccountId: acc.id });
    expect(removed.structuredContent).toEqual({ ok: true });
    expect(await prisma.appleAccount.count()).toBe(0);
  });

  it("returns an Apple check failure as a readable tool error", async () => {
    const acc = await account({ nextPeriod: "2026-01" });
    const c = await connect();
    const check = await call(c, "check_apple_account", { appleAccountId: acc.id });
    expect(check.isError).toBe(true);
    expect(check.content[0].text).toBe("The private key is not a valid .p8 file");
    const discover = await call(c, "discover_apple_products", { appleAccountId: acc.id });
    expect(discover.isError).toBe(true);
    expect(discover.content[0].text).toBe("The private key is not a valid .p8 file");
  });

  it("rejects an invoice with an unknown group key", async () => {
    const acc = await account();
    const rep = await prisma.appStoreReport.create({ data: { accountId: acc.id, period: "2026-11", periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31"), lines: [], estimatedCents: 0 } });
    const c = await connect();
    const res = await call(c, "issue_apple_invoice", { appleAccountId: acc.id, reportId: rep.id, amounts: { "app:x": 100 }, date: "2026-11-10" });
    expect(res.isError).toBe(true);
  });

  it("reports the security status without secrets", async () => {
    await prisma.adminPasskey.create({
      data: { credentialId: "cred-secret-id", publicKey: Buffer.from("pubkey-bytes"), name: "My laptop" },
    });
    const c = await connect();
    const res = await call(c, "get_security_status");
    const text = res.content[0].text;
    expect(res.structuredContent).toMatchObject({ factors: { passkeys: [{ name: "My laptop" }], authenticator: false } });
    expect(text).not.toContain("cred-secret-id");
    expect(text).not.toContain("publicKey");
    expect(text).not.toContain("totpSecret");
    expect((res.structuredContent as { connectedApps: unknown[] }).connectedApps).toHaveLength(1);
  });

  it("revoking the current grant makes the next call 401", async () => {
    const token = await mintAccessToken();
    const c = await connect(token);
    const status = await call(c, "get_security_status");
    const [grant] = (status.structuredContent as { connectedApps: { id: string }[] }).connectedApps;
    const res = await call(c, "revoke_connected_app", { grantId: grant.id });
    expect(res.isError).toBeFalsy();
    const after = await mcpFetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
    );
    expect(after.status).toBe(401);
  });
});

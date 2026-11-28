import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/mcp/route";
import { ALL_TOOLS } from "@/lib/mcp/server";
import { prisma } from "@/lib/prisma";
import { hasTestDb, resetDb } from "../helpers/db";
import { mcpClient, mintAccessToken } from "../helpers/mcp";

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
});

function rawPost(url: string, token?: string): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return new Request(url, { method: "POST", headers, body: INIT_BODY });
}

const CHALLENGE_HEADER = 'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource", scope="admin"';

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

describe.skipIf(!hasTestDb)("MCP endpoint (integration)", () => {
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

  it("answers 401 with the resource metadata challenge without a token", async () => {
    const res = await POST(rawPost("http://localhost:3000/api/mcp"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(CHALLENGE_HEADER);
  });

  it("adds error=invalid_token when a bad token is sent", async () => {
    const res = await POST(rawPost("http://localhost:3000/api/mcp", "not-a-token"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`${CHALLENGE_HEADER}, error="invalid_token"`);
  });

  it("builds the challenge from PUBLIC_BASE_URL, not from the request URL", async () => {
    const previous = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = "http://localhost:3000/";
    try {
      const res = await POST(rawPost("http://internal:8080/api/mcp"));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(CHALLENGE_HEADER);
    } finally {
      process.env.PUBLIC_BASE_URL = previous;
    }
  });

  it("lists the tools with their annotations", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(tools).toHaveLength(ALL_TOOLS.length);
    expect([...byName.keys()].sort()).toEqual(
      [
        "assign_apple_products",
        "get_apple_account",
        "get_apple_key_upload_link",
        "get_security_status",
        "list_apple_accounts",
        "remove_apple_account",
        "revoke_connected_app",
        "save_apple_account",
        "set_apple_account_dry_run",
        "set_apple_account_live",
        "set_apple_report_dismissed",
        "issue_apple_invoice",
        "discover_apple_products",
        "check_apple_account",
        "confirm_not_in_fic",
        "create_project",
        "delete_invoice",
        "disconnect_fic_account",
        "get_api_guide",
        "get_company",
        "get_fic_options",
        "get_invoice",
        "get_overview",
        "get_project",
        "list_fic_accounts",
        "list_fic_companies",
        "list_invoices",
        "list_projects",
        "remove_company",
        "remove_fic_account",
        "rename_fic_account",
        "retry_invoice",
        "rotate_api_key",
        "select_project_company",
        "set_project_dry_run",
        "set_project_live",
        "start_fic_connection",
        "test_invoice",
        "update_company",
        "update_project",
      ].sort(),
    );
    for (const name of ["set_project_live", "rotate_api_key"]) {
      expect(byName.get(name)!._meta?.["anthropic/requiresUserInteraction"]).toBe(true);
      expect(byName.get(name)!.annotations?.destructiveHint).toBe(true);
    }
    expect(byName.get("list_projects")!.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_project")!._meta?.["anthropic/requiresUserInteraction"]).toBeUndefined();
    const updateProps = Object.keys((byName.get("update_project")!.inputSchema.properties ?? {}) as object);
    expect(updateProps).toContain("projectId");
    expect(updateProps).toContain("overrides");
    expect(updateProps).not.toContain("dryRun");
  });

  it("creates a project in dry run, reads it and goes live", async () => {
    const c = await connect();
    const created = await call(c, "create_project", { name: "My App" });
    expect(created.isError).toBeFalsy();
    const body = created.structuredContent as { project: { id: string; dryRun: boolean }; apiKey: string; note: string };
    expect(body.apiKey).toMatch(/\S{20,}/);
    expect(body.note).toBe("Shown once. Store it in the app's environment now.");
    expect(created.content[0].text).not.toContain("apiKeyHash");

    const detail = await call(c, "get_project", { projectId: body.project.id });
    expect(detail.isError).toBeFalsy();
    expect(detail.structuredContent).toMatchObject({ id: body.project.id, dryRun: true });
    expect(detail.content[0].text).not.toContain("apiKeyHash");
    expect(detail.content[0].text).not.toContain(body.apiKey);

    const list = await call(c, "list_projects");
    expect(list.content[0].text).not.toContain("apiKeyHash");
    expect(list.content[0].text).toContain(body.project.id);

    const live = await call(c, "set_project_live", { projectId: body.project.id });
    expect(live.structuredContent).toMatchObject({ dryRun: false });
    const dry = await call(c, "set_project_dry_run", { projectId: body.project.id });
    expect(dry.structuredContent).toMatchObject({ dryRun: true });

    const updated = await call(c, "update_project", { projectId: body.project.id, name: "Renamed" });
    expect(updated.structuredContent).toMatchObject({ name: "Renamed", dryRun: true });

    const rotated = await call(c, "rotate_api_key", { projectId: body.project.id });
    const rotatedBody = rotated.structuredContent as { apiKey: string };
    expect(rotatedBody.apiKey).not.toBe(body.apiKey);
  });

  it("returns tool errors as isError results", async () => {
    const c = await connect();
    const missing = await call(c, "get_project", { projectId: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toBe("Unknown project.");

    const both = await call(c, "select_project_company", { projectId: "nope", companyId: "c1", accountId: "a1", ficCompanyId: 1 });
    expect(both.isError).toBe(true);
    const none = await call(c, "select_project_company", { projectId: "nope" });
    expect(none.isError).toBe(true);
  });

  it("returns the overview and the API guide", async () => {
    const c = await connect();
    const overview = await call(c, "get_overview");
    expect(overview.structuredContent).toMatchObject({ projects: [], failedInvoices: 0 });
    const guide = await call(c, "get_api_guide");
    expect((guide.structuredContent as { markdown: string }).markdown).toContain("http://localhost:3000");
  });
});

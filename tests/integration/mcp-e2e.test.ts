import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// A cookie jar standing in for next/headers.
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const security = await import("@/lib/admin-security");
const session = await import("@/lib/admin-session");
const { loginAction } = await import("@/app/admin/actions");
const { verifyCodeAction } = await import("@/app/admin/security-actions");
const { allowAction } = await import("@/app/oauth/authorize/consent-actions");
const { authorizeDecision, authorizeLimiter } = await import("@/lib/oauth/authorize-request");
const { POST: register } = await import("@/app/oauth/register/route");
const { POST: token } = await import("@/app/oauth/token/route");
const { registrationLimiter } = await import("@/lib/oauth/clients");
const { tokenLimiter } = await import("@/lib/oauth/endpoint-utils");
const { totpCode } = await import("@/lib/totp");
const { prisma } = await import("@/lib/prisma");
const { hasTestDb, resetDb, createAccount } = await import("../helpers/db");
const { installFicMock } = await import("../helpers/fic-mock");
const { mcpClient } = await import("../helpers/mcp");

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "http://localhost:4567/callback";
const BASE = "http://localhost:3000";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};

async function redirectOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    const match = /^REDIRECT (.+)$/.exec(error instanceof Error ? error.message : "");
    if (!match) throw error;
    return match[1];
  }
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

function tokenRequest(fields: Record<string, string>): Request {
  return new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

describe.skipIf(!hasTestDb)("MCP end to end: OAuth sign-in, tools, refresh, revoke", () => {
  beforeEach(async () => {
    jar.clear();
    authorizeLimiter.reset();
    registrationLimiter.reset();
    tokenLimiter.reset();
    await resetDb();
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  it("registers, signs in with password and TOTP, consents, calls tools, refreshes and gets revoked", async () => {
    // Second factor on, as the OAuth server requires.
    const now = Date.now() - 60_000;
    await security.startTotpSetup();
    const pending = (await security.pendingTotp())!;
    await security.confirmTotp(totpCode(pending.secret, now), now);

    // Dynamic client registration.
    const registered = await register(
      new Request(`${BASE}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      }),
    );
    expect(registered.status).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;

    // Authorize request without a resource parameter.
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "xyz",
      scope: "admin",
    });
    const next = `/oauth/authorize?${params.toString()}`;

    // A panel session alone is not enough: the authorize page sends the user to the login.
    await session.createAdminSession();
    expect(await authorizeDecision(params)).toEqual({ kind: "login", url: `/admin/login?next=${encodeURIComponent(next)}` });

    // Password, then TOTP, both carrying `next`: back to the authorize request.
    expect(await redirectOf(loginAction({}, form({ password: "test-admin-password", next })))).toBe("/admin/login/verify");
    expect(await redirectOf(verifyCodeAction({}, form({ method: "totp", code: totpCode(pending.secret) })))).toBe(next);

    // Consent page, then Allow.
    expect(await authorizeDecision(params)).toMatchObject({ kind: "consent", request: { clientId, clientName: "Claude Code" } });
    const target = new URL((await redirectOf(allowAction(form({ query: params.toString() }))))!);
    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT);
    expect(target.searchParams.get("state")).toBe("xyz");
    const code = target.searchParams.get("code")!;

    // Token exchange, no resource.
    const exchanged = await token(
      tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER }),
    );
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string; token_type: string };
    expect(tokens.token_type).toBe("Bearer");

    // Tools. The Fatture in Cloud side is the only fake.
    const fic = installFicMock({ companies: [{ id: 4242, name: "Acme Srl" }] });
    const account = await createAccount();
    let client = await mcpClient(tokens.access_token);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as ToolResult;

    const overview = await call("get_overview");
    expect(overview.isError).toBeFalsy();
    expect(overview.structuredContent).toMatchObject({ projects: [] });

    const created = await call("create_project", { name: "E2E App" });
    expect(created.isError).toBeFalsy();
    const projectId = (created.structuredContent as { project: { id: string } }).project.id;

    const selected = await call("select_project_company", { projectId, accountId: account.id, ficCompanyId: 4242 });
    expect(selected.isError, selected.content[0]?.text).toBeFalsy();
    const companyId = (await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).companyId!;

    const updated = await call("update_company", {
      companyId,
      fiscalRegime: "FORFETTARIO",
      vatTypeId: 10,
      paymentAccountId: 20,
      paymentMethodId: 30,
      stampDutyVatTypeId: 40,
      numeration: "/E",
      itemCode: "ITEM",
    });
    expect(updated.isError, updated.content[0]?.text).toBeFalsy();

    const tested = await call("test_invoice", { projectId, category: "IT_PRIVATE" });
    expect(tested.isError, tested.content[0]?.text).toBeFalsy();
    expect(tested.structuredContent).toMatchObject({ dryRun: true, status: "ISSUED" });
    expect(fic.callsTo(/\/issued_documents\/totals$/)).toHaveLength(1);
    expect(fic.callsTo(/\/issued_documents$/)).toHaveLength(0);
    await client.close();

    // Refresh: the new access token works.
    const refreshed = await token(tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }));
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(rotated.access_token).not.toBe(tokens.access_token);
    client = await mcpClient(rotated.access_token);

    // Revoke this very connection through the tool: the next connection is a 401.
    const status = await call("get_security_status");
    const apps = (status.structuredContent as { connectedApps: { id: string }[] }).connectedApps;
    expect(apps).toHaveLength(1);
    const revoked = await call("revoke_connected_app", { grantId: apps[0].id });
    expect(revoked.isError).toBeFalsy();
    await client.close();

    await expect(mcpClient(rotated.access_token)).rejects.toThrow(/401|Unauthorized|invalid_token/i);
    const again = await token(tokenRequest({ grant_type: "refresh_token", refresh_token: rotated.refresh_token, client_id: clientId }));
    expect(again.status).toBe(400);
  });
});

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
const { allowAction, denyAction } = await import("@/app/oauth/authorize/consent-actions");
const { authorizeDecision, authorizeLimiter, parseAuthorizeRequest } = await import("@/lib/oauth/authorize-request");
const { isSafeNext, hasFreshSignIn } = await import("@/lib/oauth/fresh-auth");
const { registerClient } = await import("@/lib/oauth/clients");
const { exchangeCode, OAuthError } = await import("@/lib/oauth/grants");
const { totpCode } = await import("@/lib/totp");
const { prisma } = await import("@/lib/prisma");
const { hasTestDb, resetDb } = await import("../helpers/db");

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "http://localhost:4567/callback";
const ISS = "http%3A%2F%2Flocalhost%3A3000";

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

async function enableTotp() {
  const now = Date.now() - 60_000;
  await security.startTotpSetup();
  const pending = (await security.pendingTotp())!;
  await security.confirmTotp(totpCode(pending.secret, now), now);
  return pending.secret;
}

let clientId: string;

function authorizeParams(overrides: Record<string, string | null> = {}): URLSearchParams {
  const base: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "admin",
    resource: "http://localhost:3000/api/mcp",
    ...overrides,
  };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== null) params.set(k, v);
  return params;
}

const nextOf = (params: URLSearchParams) => `/oauth/authorize?${params.toString()}`;

/** Password + TOTP with `next`: returns where the second step redirects. */
async function freshSignIn(secret: string, next: string): Promise<string | null> {
  expect(await redirectOf(loginAction({}, form({ password: "test-admin-password", next })))).toBe("/admin/login/verify");
  return redirectOf(verifyCodeAction({}, form({ method: "totp", code: totpCode(secret) })));
}

describe.skipIf(!hasTestDb)("OAuth authorize and consent", () => {
  beforeEach(async () => {
    jar.clear();
    authorizeLimiter.reset();
    await resetDb();
    clientId = (await registerClient({ client_name: "Claude Code", redirect_uris: [REDIRECT] })).client_id;
  });
  afterAll(() => prisma.$disconnect());

  it("accepts only authorize paths as next", () => {
    expect(isSafeNext("/oauth/authorize?client_id=a")).toBe(true);
    expect(isSafeNext("https://evil.example")).toBe(false);
    expect(isSafeNext("//evil.example/oauth/authorize?x")).toBe(false);
    expect(isSafeNext("/oauth/authorize")).toBe(false);
    expect(isSafeNext("/oauth/authorizer?x")).toBe(false);
    expect(isSafeNext("/oauth/authorize?\\evil")).toBe(false);
    expect(isSafeNext("/admin")).toBe(false);
  });

  it("refuses while no second factor is configured", async () => {
    expect(await authorizeDecision(authorizeParams())).toEqual({ kind: "needs_2fa" });
  });

  it("requires a fresh sign-in even with a valid panel session", async () => {
    await enableTotp();
    await session.createAdminSession();
    expect(await session.isAdmin()).toBe(true);
    const params = authorizeParams();
    expect(await authorizeDecision(params)).toEqual({
      kind: "login",
      url: `/admin/login?next=${encodeURIComponent(nextOf(params))}`,
    });
  });

  it("returns to the authorize request after password and TOTP, then shows the consent", async () => {
    const secret = await enableTotp();
    const params = authorizeParams();
    expect(await freshSignIn(secret, nextOf(params))).toBe(nextOf(params));
    expect(jar.has("fici_oauth_fresh")).toBe(true);
    expect(await hasFreshSignIn(nextOf(params))).toBe(true);
    const decision = await authorizeDecision(params);
    expect(decision).toMatchObject({
      kind: "consent",
      query: params.toString(),
      request: { clientId, clientName: "Claude Code", redirectUri: REDIRECT, state: "xyz", scope: "admin" },
    });
  });

  it("does not accept a marker set for another request", async () => {
    const secret = await enableTotp();
    await freshSignIn(secret, nextOf(authorizeParams({ state: "other" })));
    const params = authorizeParams();
    expect(await authorizeDecision(params)).toEqual({
      kind: "login",
      url: `/admin/login?next=${encodeURIComponent(nextOf(params))}`,
    });
  });

  it("allow issues a single-use code bound to the request and consumes the marker", async () => {
    const secret = await enableTotp();
    const params = authorizeParams();
    await freshSignIn(secret, nextOf(params));

    const target = await redirectOf(allowAction(form({ query: params.toString() })));
    const url = new URL(target!);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe("xyz");
    expect(url.searchParams.get("iss")).toBe("http://localhost:3000");
    expect(target).toMatch(new RegExp(`^http://localhost:4567/callback\\?code=[^&]+&state=xyz&iss=${ISS}$`));
    const code = url.searchParams.get("code")!;

    const exchange = () =>
      exchangeCode({ code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER, ip: null, resource: "http://localhost:3000/api/mcp" });
    await expect(exchange()).resolves.toMatchObject({ token_type: "Bearer", scope: "admin" });
    await expect(exchange()).rejects.toBeInstanceOf(OAuthError);

    // The marker is spent: a second allow goes back to the sign-in.
    expect(jar.has("fici_oauth_fresh")).toBe(false);
    expect(await redirectOf(allowAction(form({ query: params.toString() })))).toBe(
      `/admin/login?next=${encodeURIComponent(nextOf(params))}`,
    );
  });

  it("binds the code to the requested resource", async () => {
    const secret = await enableTotp();
    const params = authorizeParams();
    await freshSignIn(secret, nextOf(params));
    const code = new URL((await redirectOf(allowAction(form({ query: params.toString() }))))!).searchParams.get("code")!;
    const row = await prisma.oAuthCode.findFirstOrThrow();
    expect(row.resource).toBe("http://localhost:3000/api/mcp");
    expect(code).toBeTruthy();
  });

  it("deny returns access_denied to the client", async () => {
    const secret = await enableTotp();
    const params = authorizeParams();
    await freshSignIn(secret, nextOf(params));
    expect(await redirectOf(denyAction(form({ query: params.toString() })))).toBe(
      `${REDIRECT}?error=access_denied&error_description=The+request+was+denied&state=xyz&iss=${ISS}`,
    );
    expect(jar.has("fici_oauth_fresh")).toBe(false);
    expect(await prisma.oAuthCode.count()).toBe(0);
  });

  it("sends a wrong resource back to the client as invalid_target", async () => {
    await enableTotp();
    const decision = await authorizeDecision(authorizeParams({ resource: "https://other/api/mcp" }));
    expect(decision.kind).toBe("redirect");
    const url = new URL((decision as { url: string }).url);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get("error")).toBe("invalid_target");
    expect(url.searchParams.get("state")).toBe("xyz");
    expect(url.searchParams.get("iss")).toBe("http://localhost:3000");
  });

  it("redirects other request errors to the client", async () => {
    await enableTotp();
    const errorOf = async (overrides: Record<string, string | null>) => {
      const decision = await authorizeDecision(authorizeParams(overrides));
      expect(decision.kind).toBe("redirect");
      return new URL((decision as { url: string }).url).searchParams.get("error");
    };
    expect(await errorOf({ response_type: "token" })).toBe("unsupported_response_type");
    expect(await errorOf({ code_challenge_method: "plain" })).toBe("invalid_request");
    expect(await errorOf({ code_challenge_method: null })).toBe("invalid_request");
    expect(await errorOf({ code_challenge: null })).toBe("invalid_request");
    expect(await errorOf({ scope: "admin write" })).toBe("invalid_scope");
    // Scope and resource are optional.
    expect((await authorizeDecision(authorizeParams({ scope: null, resource: null }))).kind).toBe("login");
  });

  it("shows an error page, never a redirect, for an unknown client or redirect URI", async () => {
    await enableTotp();
    expect(await authorizeDecision(authorizeParams({ client_id: "dcr_unknown" }))).toMatchObject({ kind: "error" });
    expect(await authorizeDecision(authorizeParams({ redirect_uri: "https://evil.example/cb" }))).toMatchObject({ kind: "error" });
    expect(await authorizeDecision(authorizeParams({ redirect_uri: null }))).toMatchObject({ kind: "error" });
    const error = await parseAuthorizeRequest(authorizeParams({ client_id: "dcr_unknown" })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OAuthError);
    expect((error as { redirectable: boolean }).redirectable).toBe(false);
  });

  it("rate-limits authorize requests per address", async () => {
    await enableTotp();
    for (let i = 0; i < 30; i++) await authorizeDecision(authorizeParams());
    expect(await authorizeDecision(authorizeParams())).toMatchObject({ kind: "error" });
  });

  it("ignores an unsafe next at login", async () => {
    const secret = await enableTotp();
    expect(await freshSignIn(secret, "https://evil.example")).toBe("/admin");
    expect(jar.has("fici_oauth_fresh")).toBe(false);
  });

  it("without a second factor the login never marks a fresh sign-in", async () => {
    const next = nextOf(authorizeParams());
    expect(await redirectOf(loginAction({}, form({ password: "test-admin-password", next })))).toBe("/admin");
    expect(jar.has("fici_oauth_fresh")).toBe(false);
  });

  it("the marker needs the panel session it came with", async () => {
    const secret = await enableTotp();
    const params = authorizeParams();
    await freshSignIn(secret, nextOf(params));
    await session.destroyAdminSession();
    expect(await hasFreshSignIn(nextOf(params))).toBe(false);
  });
});

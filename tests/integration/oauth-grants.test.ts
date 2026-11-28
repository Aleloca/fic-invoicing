import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bumpSessionVersion } from "@/lib/admin-security";
import { sha256Hex } from "@/lib/crypto";
import {
  OAuthError,
  exchangeCode,
  issueCode,
  listGrants,
  refreshTokens,
  revokeAllGrants,
  revokeGrant,
  revokeToken,
  verifyAccessToken,
  type TokenSet,
} from "@/lib/oauth/grants";
import { prisma } from "@/lib/prisma";
import { hasTestDb, resetDb } from "../helpers/db";

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const CLIENT = "https://client.example/oauth/metadata.json";
const REDIRECT = "http://localhost:4567/callback";
const DAY_MS = 86_400_000;

const RESOURCE = "http://localhost:3000/api/mcp";

async function newCode(resource?: string | null): Promise<string> {
  return issueCode({ clientId: CLIENT, clientName: "Test client", redirectUri: REDIRECT, codeChallenge: CHALLENGE, resource });
}

function exchange(code: string, overrides: Partial<Parameters<typeof exchangeCode>[0]> = {}): Promise<TokenSet> {
  return exchangeCode({ code, clientId: CLIENT, redirectUri: REDIRECT, codeVerifier: VERIFIER, ip: "10.0.0.1", ...overrides });
}

async function authorize(): Promise<TokenSet> {
  return exchange(await newCode());
}

async function expectOAuthError(promise: Promise<unknown>, code: OAuthError["code"]): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe(code);
}

describe.skipIf(!hasTestDb)("OAuth grants (integration)", () => {
  beforeEach(resetDb);
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  it("issues a code, exchanges it and verifies the access token", async () => {
    const tokens = await authorize();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "admin" });
    expect(tokens.access_token).not.toBe(tokens.refresh_token);

    const verified = await verifyAccessToken(tokens.access_token);
    expect(verified).not.toBeNull();

    const grants = await listGrants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ id: verified!.grantId, clientId: CLIENT, clientName: "Test client", lastIp: "10.0.0.1" });

    // Only hashes are stored.
    const rows = await prisma.oAuthToken.findMany();
    expect(rows.map((r) => r.tokenHash).sort()).toEqual(
      [sha256Hex(tokens.access_token), sha256Hex(tokens.refresh_token)].sort(),
    );
  });

  it("rejects unknown tokens", async () => {
    expect(await verifyAccessToken("nope")).toBeNull();
    const tokens = await authorize();
    // A refresh token is not an access token.
    expect(await verifyAccessToken(tokens.refresh_token)).toBeNull();
    await expectOAuthError(refreshTokens({ refreshToken: tokens.access_token, clientId: CLIENT, ip: null }), "invalid_grant");
  });

  it("revokes the grant when a code is used twice", async () => {
    const code = await newCode();
    const first = await exchange(code);
    await expectOAuthError(exchange(code), "invalid_grant");
    expect(await verifyAccessToken(first.access_token)).toBeNull();
    await expectOAuthError(refreshTokens({ refreshToken: first.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
  });

  it("rejects a wrong PKCE verifier", async () => {
    await expectOAuthError(exchange(await newCode(), { codeVerifier: VERIFIER.replace("d", "e") }), "invalid_grant");
  });

  it("rejects a different client or redirect URI", async () => {
    await expectOAuthError(exchange(await newCode(), { clientId: "https://other.example/c.json" }), "invalid_grant");
    await expectOAuthError(exchange(await newCode(), { redirectUri: "http://localhost:9999/callback" }), "invalid_grant");
  });

  it("rejects an expired code", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const code = await newCode();
    vi.setSystemTime(Date.now() + 61_000);
    await expectOAuthError(exchange(code), "invalid_grant");
  });

  it("rejects a code when the session version changed after consent", async () => {
    const code = await newCode();
    await bumpSessionVersion();
    await expectOAuthError(exchange(code), "invalid_grant");
    expect(await prisma.oAuthGrant.count()).toBe(0);
  });

  it("rejects a code when the admin password changed after consent", async () => {
    const code = await newCode();
    const saved = process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD = "a-new-admin-password";
    try {
      await expectOAuthError(exchange(code), "invalid_grant");
    } finally {
      process.env.ADMIN_PASSWORD = saved;
    }
    expect(await prisma.oAuthGrant.count()).toBe(0);
  });

  it("burns pending codes on revokeAllGrants", async () => {
    const code = await newCode();
    await revokeAllGrants();
    await expectOAuthError(exchange(code), "invalid_grant");
    expect(await prisma.oAuthGrant.count()).toBe(0);
  });

  it("burns the client's pending codes on revokeGrant", async () => {
    const tokens = await authorize();
    const pending = await newCode();
    await revokeGrant((await verifyAccessToken(tokens.access_token))!.grantId);
    await expectOAuthError(exchange(pending), "invalid_grant");
  });

  it("checks the resource against the authorization request", async () => {
    await expectOAuthError(exchange(await newCode(RESOURCE), { resource: "https://other.example/api/mcp" }), "invalid_target");
    expect(await verifyAccessToken((await exchange(await newCode(RESOURCE), { resource: RESOURCE })).access_token)).not.toBeNull();
    // Either side may omit it.
    expect(await exchange(await newCode(RESOURCE))).toMatchObject({ token_type: "Bearer" });
    expect(await exchange(await newCode(null), { resource: RESOURCE })).toMatchObject({ token_type: "Bearer" });
  });

  it("rotates refresh tokens and revokes the grant on reuse", async () => {
    const first = await authorize();
    const second = await refreshTokens({ refreshToken: first.refresh_token, clientId: CLIENT, ip: "10.0.0.2" });
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await verifyAccessToken(second.access_token)).not.toBeNull();
    expect((await listGrants())[0].lastIp).toBe("10.0.0.2");

    // Reusing the rotated token revokes the whole grant.
    await expectOAuthError(refreshTokens({ refreshToken: first.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
    expect(await verifyAccessToken(second.access_token)).toBeNull();
    await expectOAuthError(refreshTokens({ refreshToken: second.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
    expect(await listGrants()).toHaveLength(0);
  });

  it("rejects a refresh from a different client", async () => {
    const tokens = await authorize();
    await expectOAuthError(
      refreshTokens({ refreshToken: tokens.refresh_token, clientId: "https://other.example/c.json", ip: null }),
      "invalid_grant",
    );
  });

  it("serializes concurrent refreshes with the same token", async () => {
    const tokens = await authorize();
    const results = await Promise.allSettled([
      refreshTokens({ refreshToken: tokens.refresh_token, clientId: CLIENT, ip: null }),
      refreshTokens({ refreshToken: tokens.refresh_token, clientId: CLIENT, ip: null }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(OAuthError);
        expect((r.reason as OAuthError).code).toBe("invalid_grant");
      }
    }
    const grants = await prisma.oAuthGrant.findMany();
    expect(grants).toHaveLength(1);
    expect(grants[0].revokedAt).not.toBeNull();
    for (const r of fulfilled) {
      expect(await verifyAccessToken((r as PromiseFulfilledResult<TokenSet>).value.access_token)).toBeNull();
    }
  });

  it("expires access tokens after one hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const tokens = await authorize();
    vi.setSystemTime(Date.now() + 3601_000);
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it("invalidates grants when the session version changes", async () => {
    const tokens = await authorize();
    await bumpSessionVersion();
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();
    await expectOAuthError(refreshTokens({ refreshToken: tokens.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
  });

  it("invalidates grants when the admin password changes", async () => {
    const tokens = await authorize();
    const saved = process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD = "a-new-admin-password";
    try {
      expect(await verifyAccessToken(tokens.access_token)).toBeNull();
      await expectOAuthError(refreshTokens({ refreshToken: tokens.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
    } finally {
      process.env.ADMIN_PASSWORD = saved;
    }
    expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();
  });

  it("expires a grant after 30 days without use, sliding on refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await authorize();
    vi.setSystemTime(Date.now() + 29 * DAY_MS);
    const second = await refreshTokens({ refreshToken: first.refresh_token, clientId: CLIENT, ip: null });
    vi.setSystemTime(Date.now() + 29 * DAY_MS);
    const third = await refreshTokens({ refreshToken: second.refresh_token, clientId: CLIENT, ip: null });
    vi.setSystemTime(Date.now() + 31 * DAY_MS);
    await expectOAuthError(refreshTokens({ refreshToken: third.refresh_token, clientId: CLIENT, ip: null }), "invalid_grant");
    expect(await listGrants()).toHaveLength(0);
  });

  it("updates lastUsedAt at most once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const tokens = await authorize();
    const { grantId } = (await verifyAccessToken(tokens.access_token))!;
    const lastUsed = async () => (await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grantId } })).lastUsedAt!.getTime();
    const t0 = await lastUsed();
    vi.setSystemTime(Date.now() + 30_000);
    await verifyAccessToken(tokens.access_token);
    expect(await lastUsed()).toBe(t0);
    vi.setSystemTime(Date.now() + 31_000);
    await verifyAccessToken(tokens.access_token);
    expect(await lastUsed()).toBeGreaterThan(t0);
  });

  it("revokes by token, by grant and all grants", async () => {
    const a = await authorize();
    const b = await authorize();
    const c = await authorize();
    expect(await listGrants()).toHaveLength(3);

    await revokeToken(a.refresh_token);
    expect(await verifyAccessToken(a.access_token)).toBeNull();
    await revokeToken("unknown-token");

    const grantB = (await verifyAccessToken(b.access_token))!.grantId;
    await revokeGrant(grantB);
    expect(await verifyAccessToken(b.access_token)).toBeNull();
    expect(await verifyAccessToken(c.access_token)).not.toBeNull();
    expect(await listGrants()).toHaveLength(1);

    await revokeAllGrants();
    expect(await verifyAccessToken(c.access_token)).toBeNull();
    expect(await listGrants()).toHaveLength(0);
  });
});

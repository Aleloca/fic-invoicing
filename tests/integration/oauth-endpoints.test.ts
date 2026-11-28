import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as asMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as prMetadata } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as prMcpMetadata } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { POST as revoke } from "@/app/oauth/revoke/route";
import { POST as token } from "@/app/oauth/token/route";
import { revokeLimiter, tokenLimiter } from "@/lib/oauth/endpoint-utils";
import { issueCode, verifyAccessToken, type TokenSet } from "@/lib/oauth/grants";
import { prisma } from "@/lib/prisma";
import { hasTestDb, resetDb } from "../helpers/db";

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const CLIENT = "https://client.example/oauth/metadata.json";
const REDIRECT = "http://localhost:4567/callback";
const BASE = "http://localhost:3000";

function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

async function newCode(resource?: string): Promise<string> {
  return issueCode({ clientId: CLIENT, clientName: "Test", redirectUri: REDIRECT, codeChallenge: CHALLENGE, resource });
}

function codeFields(code: string, extra: Record<string, string> = {}): Record<string, string> {
  return { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: VERIFIER, ...extra };
}

async function authorize(): Promise<TokenSet> {
  const res = await token(form("/oauth/token", codeFields(await newCode())));
  expect(res.status).toBe(200);
  return (await res.json()) as TokenSet;
}

describe("OAuth discovery metadata", () => {
  it("serves the authorization server metadata without double slashes", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", "http://localhost:3000/");
    try {
      const res = asMetadata();
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toEqual({
        issuer: BASE,
        authorization_endpoint: `${BASE}/oauth/authorize`,
        token_endpoint: `${BASE}/oauth/token`,
        registration_endpoint: `${BASE}/oauth/register`,
        revocation_endpoint: `${BASE}/oauth/revoke`,
        scopes_supported: ["admin"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });

      const expected = {
        resource: `${BASE}/api/mcp`,
        authorization_servers: [BASE],
        scopes_supported: ["admin"],
        bearer_methods_supported: ["header"],
        resource_name: "fic-invoicing",
      };
      for (const handler of [prMetadata, prMcpMetadata]) {
        const pr = handler();
        expect(pr.headers.get("access-control-allow-origin")).toBe("*");
        expect(pr.headers.get("cache-control")).toBe("public, max-age=3600");
        expect(await pr.json()).toEqual(expected);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(!hasTestDb)("OAuth token and revoke endpoints (integration)", () => {
  beforeEach(async () => {
    await resetDb();
    tokenLimiter.reset();
    revokeLimiter.reset();
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  it("exchanges a code without resource and the token verifies", async () => {
    const tokens = await authorize();
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "admin", expires_in: 3600 });
    expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();
  });

  it("sets no-store on token responses", async () => {
    const res = await token(form("/oauth/token", codeFields(await newCode())));
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts the matching resource and rejects another with invalid_target", async () => {
    const ok = await token(form("/oauth/token", codeFields(await newCode(), { resource: `${BASE}/api/mcp` })));
    expect(ok.status).toBe(200);
    const bad = await token(form("/oauth/token", codeFields(await newCode(), { resource: `${BASE}/api/other` })));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_target" });
  });

  it("checks the resource on the refresh grant too", async () => {
    const tokens = await authorize();
    const base = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT };
    const bad = await token(form("/oauth/token", { ...base, resource: `${BASE}/x` }));
    expect(await bad.json()).toMatchObject({ error: "invalid_target" });
    const ok = await token(form("/oauth/token", { ...base, resource: `${BASE}/api/mcp` }));
    expect(ok.status).toBe(200);
  });

  it("rejects unsupported grant types, bad content type and missing fields", async () => {
    const pw = await token(form("/oauth/token", { grant_type: "password", client_id: CLIENT }));
    expect(pw.status).toBe(400);
    expect(await pw.json()).toMatchObject({ error: "unsupported_grant_type" });

    const json = await token(
      new Request(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    );
    expect(json.status).toBe(400);
    expect(await json.json()).toMatchObject({ error: "invalid_request" });

    const noClient = await token(form("/oauth/token", { grant_type: "refresh_token", refresh_token: "x" }));
    expect(await noClient.json()).toMatchObject({ error: "invalid_request" });
    const noVerifier = await token(form("/oauth/token", { grant_type: "authorization_code", code: "x", client_id: CLIENT }));
    expect(await noVerifier.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects an oversized body", async () => {
    const res = await token(form("/oauth/token", { grant_type: "refresh_token", client_id: CLIENT, junk: "a".repeat(20_000) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("maps grant errors to invalid_grant", async () => {
    const res = await token(form("/oauth/token", codeFields("unknown-code")));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("serializes concurrent refreshes: at most one wins and the grant ends revoked", async () => {
    const tokens = await authorize();
    const fields = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLIENT };
    const results = await Promise.all([token(form("/oauth/token", fields)), token(form("/oauth/token", fields))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await prisma.oAuthGrant.count({ where: { revokedAt: null } })).toBe(0);
    const winner = (await results.find((r) => r.status === 200)!.json()) as TokenSet;
    expect(await verifyAccessToken(winner.access_token)).toBeNull();
  });

  it("revokes a token (always 200) and the access token stops working", async () => {
    const tokens = await authorize();
    const res = await revoke(form("/oauth/revoke", { token: tokens.refresh_token, token_type_hint: "refresh_token" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await verifyAccessToken(tokens.access_token)).toBeNull();

    const unknown = await revoke(form("/oauth/revoke", { token: "does-not-exist" }));
    expect(unknown.status).toBe(200);
  });

  it("rate limits the token and revoke endpoints at 30 per minute per IP", async () => {
    const headers = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 30; i++) {
      expect((await revoke(form("/oauth/revoke", { token: "x" }, headers))).status).toBe(200);
    }
    const limited = await revoke(form("/oauth/revoke", { token: "x" }, headers));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    const bad = { grant_type: "password", client_id: CLIENT };
    for (let i = 0; i < 30; i++) await token(form("/oauth/token", bad, headers));
    expect((await token(form("/oauth/token", bad, headers))).status).toBe(429);
  });
});

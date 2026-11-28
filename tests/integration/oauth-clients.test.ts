import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/oauth/register/route";
import { OAuthError } from "@/lib/oauth/grants";
import { ClientRegistrationError, registerClient, registrationLimiter, resolveClient } from "@/lib/oauth/clients";
import { prisma } from "@/lib/prisma";
import { hasTestDb, resetDb } from "../helpers/db";

const CIMD_ID = "https://client.example/oauth/metadata.json";

function register(body: unknown, ip = "203.0.113.7"): Promise<Response> {
  return POST(
    new Request("http://localhost:3000/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `1.2.3.4, ${ip}` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function cimdDeps(document: Record<string, unknown>, cacheControl = "max-age=600") {
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(document), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": cacheControl } }),
  );
  return { fetch: fetch as unknown as typeof globalThis.fetch, lookup: async () => ["93.184.216.34"], fetchMock: fetch };
}

async function expectInvalidClient(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe("invalid_client");
}

describe.skipIf(!hasTestDb)("OAuth clients (integration)", () => {
  beforeEach(async () => {
    await resetDb();
    registrationLimiter.reset();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("POST /oauth/register", () => {
    it("registers a loopback client and resolveClient returns it", async () => {
      const response = await register({ client_name: "Old client", redirect_uris: ["http://localhost:0/callback"] });
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(body).toMatchObject({
        client_name: "Old client",
        redirect_uris: ["http://localhost:0/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
      expect(body.client_id).toMatch(/^dcr_[A-Za-z0-9_-]{32}$/);
      expect(Math.abs(body.client_id_issued_at - Date.now() / 1000)).toBeLessThan(10);

      expect(await resolveClient(body.client_id)).toEqual({
        clientId: body.client_id,
        clientName: "Old client",
        redirectUris: ["http://localhost:0/callback"],
      });
    });

    it("rejects a non-loopback http redirect URI", async () => {
      const response = await register({ client_name: "Evil", redirect_uris: ["http://evil.example/cb"] });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_redirect_uri");
      expect(await prisma.oAuthClient.count()).toBe(0);
    });

    it("rejects missing, empty or too many redirect URIs", async () => {
      for (const redirect_uris of [undefined, [], Array.from({ length: 11 }, (_, i) => `http://localhost/cb${i}`)]) {
        const response = await register({ client_name: "X", redirect_uris });
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe("invalid_redirect_uri");
      }
    });

    it("rejects invalid metadata", async () => {
      const cases: unknown[] = [
        "{not json",
        [],
        { client_name: "x".repeat(192), redirect_uris: ["http://localhost/cb"] },
        { redirect_uris: ["http://localhost/cb"], token_endpoint_auth_method: "client_secret_basic" },
        { redirect_uris: ["http://localhost/cb"], grant_types: ["client_credentials"] },
        { redirect_uris: ["http://localhost/cb"], response_types: ["token"] },
      ];
      for (const body of cases) {
        const response = await register(body);
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe("invalid_client_metadata");
      }
      expect(await prisma.oAuthClient.count()).toBe(0);
    });

    it("accepts a 191-character name and defaults a missing one", async () => {
      const long = await register({ client_name: "é".repeat(191), redirect_uris: ["https://app.example/cb"] });
      expect(long.status).toBe(201);
      expect((await long.json()).client_name).toBe("é".repeat(191));
      const unnamed = await register({ redirect_uris: ["https://app.example/cb"] });
      expect(unnamed.status).toBe(201);
      expect((await unnamed.json()).client_name).toBe("Unnamed client");
    });

    it("rejects a body over 16 KB", async () => {
      const response = await register({ redirect_uris: ["http://localhost/callback"], padding: "x".repeat(17 * 1024) });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_client_metadata");
      expect(await prisma.oAuthClient.count()).toBe(0);
    });

    it("rejects a redirect URI over 2 KB", async () => {
      const response = await register({ redirect_uris: [`https://app.example/${"a".repeat(2048)}`] });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_redirect_uri");
    });

    it("rate limits to 10 registrations per minute per client IP", async () => {
      const body = { redirect_uris: ["http://localhost/callback"] };
      for (let i = 0; i < 10; i++) expect((await register(body)).status).toBe(201);
      const limited = await register(body);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await register(body, "198.51.100.1")).status).toBe(201);
    });
  });

  describe("registerClient", () => {
    it("throws ClientRegistrationError with the RFC 7591 code", async () => {
      const error = await registerClient({ redirect_uris: ["javascript:alert(1)"] }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClientRegistrationError);
      expect((error as ClientRegistrationError).code).toBe("invalid_redirect_uri");
    });
  });

  describe("resolveClient", () => {
    it("rejects unknown clients", async () => {
      await expectInvalidClient(resolveClient("dcr_unknown"));
      await expectInvalidClient(resolveClient("not a client"));
      await expectInvalidClient(resolveClient(""));
    });

    it("rejects a CIMD client_id longer than the column without fetching", async () => {
      const long = `https://client.example/${"a".repeat(600)}`;
      const deps = cimdDeps({ client_id: long, client_name: "C", redirect_uris: ["http://localhost/callback"] });
      await expectInvalidClient(resolveClient(long, deps));
      expect(deps.fetchMock).not.toHaveBeenCalled();
    });

    it("fetches a CIMD client once while cached", async () => {
      const deps = cimdDeps({ client_id: CIMD_ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] });
      const expected = { clientId: CIMD_ID, clientName: "Claude Code", redirectUris: ["http://localhost/callback"] };
      expect(await resolveClient(CIMD_ID, deps)).toEqual(expected);
      expect(await resolveClient(CIMD_ID, deps)).toEqual(expected);
      expect(deps.fetchMock).toHaveBeenCalledTimes(1);

      const row = await prisma.oAuthClient.findUniqueOrThrow({ where: { clientId: CIMD_ID } });
      expect(row.kind).toBe("CIMD");
      expect(row.cacheUntil!.getTime() - row.fetchedAt!.getTime()).toBe(600_000);
    });

    it("refetches after the cache expires and stores the new document", async () => {
      const first = cimdDeps({ client_id: CIMD_ID, client_name: "Old name", redirect_uris: ["http://localhost/callback"] });
      await resolveClient(CIMD_ID, first);
      await prisma.oAuthClient.update({ where: { clientId: CIMD_ID }, data: { cacheUntil: new Date(Date.now() - 1000) } });

      const second = cimdDeps({ client_id: CIMD_ID, client_name: "New name", redirect_uris: ["http://127.0.0.1/cb"] });
      expect(await resolveClient(CIMD_ID, second)).toEqual({ clientId: CIMD_ID, clientName: "New name", redirectUris: ["http://127.0.0.1/cb"] });
      expect(second.fetchMock).toHaveBeenCalledTimes(1);
      expect(await prisma.oAuthClient.count()).toBe(1);
    });

    it("does not serve a stale document when the refetch fails", async () => {
      await resolveClient(CIMD_ID, cimdDeps({ client_id: CIMD_ID, client_name: "C", redirect_uris: ["http://localhost/callback"] }));
      await prisma.oAuthClient.update({ where: { clientId: CIMD_ID }, data: { cacheUntil: new Date(Date.now() - 1000) } });
      await expectInvalidClient(resolveClient(CIMD_ID, cimdDeps({ client_id: "https://other.example/x", client_name: "C", redirect_uris: [] })));
    });

    it("survives concurrent first resolves", async () => {
      const document = { client_id: CIMD_ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] };
      const fetch = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new Response(JSON.stringify(document), { status: 200, headers: { "Cache-Control": "max-age=600" } });
      });
      const deps = { fetch: fetch as unknown as typeof globalThis.fetch, lookup: async () => ["93.184.216.34"] };
      const expected = { clientId: CIMD_ID, clientName: "Claude Code", redirectUris: ["http://localhost/callback"] };
      for (let round = 0; round < 3; round++) {
        await resetDb();
        const results = await Promise.all([resolveClient(CIMD_ID, deps), resolveClient(CIMD_ID, deps), resolveClient(CIMD_ID, deps)]);
        for (const result of results) expect(result).toEqual(expected);
        expect(await prisma.oAuthClient.count()).toBe(1);
      }
    });

    it("does not cache a no-store document", async () => {
      const deps = cimdDeps({ client_id: CIMD_ID, client_name: "C", redirect_uris: ["http://localhost/callback"] }, "no-store");
      await resolveClient(CIMD_ID, deps);
      await resolveClient(CIMD_ID, deps);
      expect(deps.fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

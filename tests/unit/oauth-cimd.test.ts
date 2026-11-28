import { describe, expect, it, vi } from "vitest";
import { cacheLifetimeSeconds, fetchClientMetadata, isCimdClientId, isPrivateAddress } from "@/lib/oauth/cimd";
import { OAuthError } from "@/lib/oauth/grants";

const URL_ID = "https://client.example/oauth/metadata.json";

function doc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { client_id: URL_ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"], ...overrides };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function deps(response: Response | (() => Response | Promise<Response>), addresses: string[] = ["93.184.216.34"]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => (typeof response === "function" ? response() : response));
  const lookup = vi.fn<(host: string) => Promise<string[]>>(async () => addresses);
  return { fetch, lookup, fetchMock: fetch };
}

async function expectInvalidClient(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe("invalid_client");
}

describe("isCimdClientId", () => {
  it("accepts https URLs with a path", () => {
    expect(isCimdClientId(URL_ID)).toBe(true);
    expect(isCimdClientId("https://client.example/x")).toBe(true);
  });
  it("rejects anything else", () => {
    expect(isCimdClientId("https://client.example/")).toBe(false);
    expect(isCimdClientId("https://client.example")).toBe(false);
    expect(isCimdClientId("http://client.example/metadata.json")).toBe(false);
    expect(isCimdClientId("https://user:pw@client.example/metadata.json")).toBe(false);
    expect(isCimdClientId("https://client.example/metadata.json#x")).toBe(false);
    expect(isCimdClientId("dcr_abc")).toBe(false);
    expect(isCimdClientId("")).toBe(false);
  });
});

describe("isPrivateAddress", () => {
  it.each([
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe",
    "::127.0.0.1",
    "::a9fe:a9fe",
    "64:ff9b::7f00:1",
    "64:ff9b::10.0.0.1",
    "2002:7f00:1::1",
    "2002:a9fe:a9fe::",
    "not an ip",
  ])("%s is private", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["93.184.216.34", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "::8.8.8.8"])(
    "%s is public",
    (ip) => {
      expect(isPrivateAddress(ip)).toBe(false);
    },
  );
});

describe("fetchClientMetadata", () => {
  it("accepts a valid document", async () => {
    const d = deps(jsonResponse(doc(), { headers: { "Cache-Control": "max-age=600" } }));
    const result = await fetchClientMetadata(URL_ID, d);
    expect(result).toMatchObject({ client_id: URL_ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] });
    expect(result.cacheSeconds).toBe(600);
    expect(d.lookup).toHaveBeenCalledWith("client.example");
    const init = d.fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects http URLs without fetching", async () => {
    const d = deps(jsonResponse(doc({ client_id: "http://client.example/metadata.json" })));
    await expectInvalidClient(fetchClientMetadata("http://client.example/metadata.json", d));
    expect(d.fetchMock).not.toHaveBeenCalled();
  });

  it.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "::1", "fd00::1"])("rejects a host resolving to %s", async (ip) => {
    const d = deps(jsonResponse(doc()), [ip]);
    await expectInvalidClient(fetchClientMetadata(URL_ID, d));
    expect(d.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects when any resolved address is private", async () => {
    const d = deps(jsonResponse(doc()), ["93.184.216.34", "10.0.0.1"]);
    await expectInvalidClient(fetchClientMetadata(URL_ID, d));
    expect(d.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a host that does not resolve", async () => {
    const d = deps(jsonResponse(doc()), []);
    await expectInvalidClient(fetchClientMetadata(URL_ID, d));
  });

  it("checks literal IP hosts without DNS", async () => {
    for (const url of ["https://127.0.0.1/metadata.json", "https://[::1]/metadata.json", "https://[::ffff:169.254.169.254]/m"]) {
      const d = deps(jsonResponse(doc({ client_id: url })));
      await expectInvalidClient(fetchClientMetadata(url, d));
      expect(d.lookup).not.toHaveBeenCalled();
      expect(d.fetchMock).not.toHaveBeenCalled();
    }
  });

  it("rejects a body over 64 KB", async () => {
    const big = JSON.stringify(doc({ padding: "x".repeat(70 * 1024) }));
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(big))));
  });

  it("rejects a body over 64 KB even without Content-Length (streamed)", async () => {
    const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(chunk);
        else controller.close();
      },
    });
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(new Response(stream, { status: 200 }))));
  });

  it("rejects a declared oversized body and cancels it", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull() {}, cancel });
    const response = new Response(body, { status: 200, headers: { "Content-Length": String(70 * 1024) } });
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(response)));
    expect(cancel).toHaveBeenCalled();
  });

  it("counts DNS resolution in the timeout", async () => {
    const d = deps(jsonResponse(doc()));
    const started = Date.now();
    await expectInvalidClient(fetchClientMetadata(URL_ID, { ...d, lookup: () => new Promise<string[]>(() => {}), timeoutMs: 50 }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(d.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a redirect to another host", async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: "https://evil.example/metadata.json" } });
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(redirect)));
  });

  it("rejects any redirect", async () => {
    const redirect = new Response(null, { status: 301, headers: { Location: "https://client.example/other.json" } });
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(redirect)));
  });

  it("rejects a non-200 response", async () => {
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(doc(), { status: 404 }))));
  });

  it("rejects a network error or timeout", async () => {
    const d = deps(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await expectInvalidClient(fetchClientMetadata(URL_ID, d));
  });

  it("rejects a client_id mismatch", async () => {
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(doc({ client_id: "https://other.example/metadata.json" })))));
  });

  it("rejects invalid JSON and missing fields", async () => {
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse("{not json"))));
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(doc({ client_name: undefined })))));
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(doc({ redirect_uris: [] })))));
    await expectInvalidClient(fetchClientMetadata(URL_ID, deps(jsonResponse(doc({ redirect_uris: ["http://evil.example/cb"] })))));
  });

  it("keeps only allowed redirect URIs", async () => {
    const d = deps(jsonResponse(doc({ redirect_uris: ["http://evil.example/cb", "http://127.0.0.1/callback"] })));
    expect((await fetchClientMetadata(URL_ID, d)).redirect_uris).toEqual(["http://127.0.0.1/callback"]);
  });

  it("truncates client_name to 191 characters", async () => {
    const d = deps(jsonResponse(doc({ client_name: "é".repeat(300) })));
    expect((await fetchClientMetadata(URL_ID, d)).client_name).toBe("é".repeat(191));
  });

  it("caps Cache-Control max-age at 24 h", async () => {
    const d = deps(jsonResponse(doc(), { headers: { "Cache-Control": "max-age=999999" } }));
    expect((await fetchClientMetadata(URL_ID, d)).cacheSeconds).toBe(86_400);
  });
});

describe("cacheLifetimeSeconds", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const h = (init: Record<string, string>) => new Headers(init);

  it("uses max-age capped at 24 h", () => {
    expect(cacheLifetimeSeconds(h({ "Cache-Control": "public, max-age=120" }), now)).toBe(120);
    expect(cacheLifetimeSeconds(h({ "Cache-Control": "max-age=999999" }), now)).toBe(86_400);
  });
  it("does not cache no-store / no-cache", () => {
    expect(cacheLifetimeSeconds(h({ "Cache-Control": "no-store" }), now)).toBe(0);
    expect(cacheLifetimeSeconds(h({ "Cache-Control": "no-cache, max-age=600" }), now)).toBe(0);
  });
  it("falls back to Expires, then to the default", () => {
    expect(cacheLifetimeSeconds(h({ Expires: "Sat, 28 Nov 2026 12:10:00 GMT" }), now)).toBe(600);
    expect(cacheLifetimeSeconds(h({ Expires: "Sat, 28 Nov 2026 11:00:00 GMT" }), now)).toBe(0);
    expect(cacheLifetimeSeconds(h({ Expires: "Sat, 05 Dec 2026 12:00:00 GMT" }), now)).toBe(86_400);
    expect(cacheLifetimeSeconds(h({}), now)).toBe(3600);
  });
});

/**
 * Client ID Metadata Documents (MCP authorization spec 2026-07-28): a `client_id` that is an https URL is
 * the address of a JSON document describing the client. Fetching it is a server-side request to a URL
 * chosen by whoever starts an authorization, so it is locked down against SSRF:
 *
 * - https only, no credentials or fragment, the URL must have a path;
 * - every address the host resolves to (or the literal IP) must be public: one private, loopback,
 *   link-local, CGNAT, multicast or reserved address rejects the whole document;
 * - 5 s timeout for the whole exchange (DNS lookup included), body capped at 64 KB while streaming;
 * - no redirects at all (`redirect: "manual"`, any 3xx is rejected), which also rules out cross-host ones;
 * - cached per the response's cache headers, at most 24 h (see `cacheLifetimeSeconds`).
 *
 * Accepted risk: the address is checked at DNS lookup time but the connection is not pinned to it, so a
 * DNS rebinding attacker with a very short TTL could make `fetch` resolve the host again to a private
 * address. The exposure is limited: the request is a GET over https (the internal target would need a
 * certificate valid for the attacker's host name), nothing but a valid metadata document is accepted, and
 * the response body is never shown to the caller.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { BodyTooLargeError, readTextLimited } from "../read-limited";
import { OAuthError } from "./grants";
import { isAllowedRedirectUri } from "./redirect-uri";

export const CIMD_TIMEOUT_MS = 5000;
export const CIMD_MAX_BYTES = 64 * 1024;
export const CIMD_MAX_CACHE_S = 86_400;
/** Cache lifetime when the response says nothing about caching. */
export const CIMD_DEFAULT_CACHE_S = 3600;
/** `oauth_clients.clientName` is a VARCHAR(191). */
export const CLIENT_NAME_MAX = 191;
const MAX_REDIRECT_URIS = 10;

export interface ClientMetadata {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  /** How long the document may be cached, in seconds (0 = do not cache). */
  cacheSeconds: number;
}

export interface CimdDeps {
  lookup?: (host: string) => Promise<string[]>;
  fetch?: typeof fetch;
  /** Overall time budget (tests); defaults to `CIMD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Whether a client_id is a metadata document URL: https, a path other than `/`, no credentials or fragment. */
export function isCimdClientId(id: string): boolean {
  const url = parseUrl(id);
  return (
    url !== null &&
    url.protocol === "https:" &&
    url.pathname !== "/" &&
    url.pathname !== "" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !id.includes("#")
  );
}

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : null;
}

function isPrivateIPv4([a, b]: number[]): boolean {
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 || // 10/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 168) || // 192.168/16
    a >= 224 // multicast and reserved, broadcast
  );
}

/** Expands an IPv6 address into 8 16-bit groups (an embedded dotted IPv4 tail is accepted). */
function parseIPv6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(":");
  const last = text.slice(lastColon + 1);
  if (last.includes(".")) {
    // Rewrite the dotted IPv4 tail as two hex groups.
    const v4 = parseIPv4(last);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string) => (s === "" ? [] : s.split(":"));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const known = head.length + rest.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  const zeros = new Array<number>(8 - known).fill(0);
  return [...head, ...zeros.map(String), ...rest].map((g) => parseInt(g, 16));
}

/** Whether an address must not be fetched. Anything that is not a valid IP counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const v4 = parseIPv4(ip);
    return v4 === null || isPrivateIPv4(v4);
  }
  if (version !== 6) return true;
  const g = parseIPv6(ip);
  if (!g) return true;
  const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
  // IPv4-mapped ::ffff:a.b.c.d: judged as the IPv4 address it reaches.
  if (firstFiveZero && g[5] === 0xffff) return isPrivateIPv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  const embedded = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  // IPv4-compatible ::/96 (also covers :: and ::1) and NAT64 64:ff9b::/96: judged as the embedded IPv4.
  if (firstFiveZero && g[5] === 0) return isPrivateIPv4(embedded(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateIPv4(embedded(g[6], g[7]));
  // 6to4 2002::/16: the IPv4 address is in bits 16-48.
  if (g[0] === 0x2002) return isPrivateIPv4(embedded(g[1], g[2]));
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Cache lifetime of a response in seconds, capped at 24 h: `no-store`/`no-cache` → 0, else `max-age`, else
 * `Expires`, else one hour.
 */
export function cacheLifetimeSeconds(headers: Headers, now: number = Date.now()): number {
  const cacheControl = (headers.get("cache-control") ?? "").toLowerCase();
  const directives = cacheControl.split(",").map((d) => d.trim());
  if (directives.some((d) => d === "no-store" || d === "no-cache" || d.startsWith("no-cache="))) return 0;
  const maxAge = directives.map((d) => /^max-age\s*=\s*"?(\d+)"?$/.exec(d)).find((m) => m !== null);
  let seconds: number;
  if (maxAge) {
    seconds = Number(maxAge[1]);
  } else {
    const expires = headers.get("expires");
    if (expires === null) return CIMD_DEFAULT_CACHE_S;
    const at = Date.parse(expires);
    seconds = Number.isNaN(at) ? 0 : Math.floor((at - now) / 1000);
  }
  return Math.min(CIMD_MAX_CACHE_S, Math.max(0, seconds));
}

async function defaultLookup(host: string): Promise<string[]> {
  const results = await dnsLookup(host, { all: true, verbatim: true });
  return results.map((r) => r.address);
}

function reject(message: string): never {
  throw new OAuthError("invalid_client", `Client metadata document: ${message}`);
}

/** Rejects with the signal's reason as soon as it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, rejectPromise) => {
    const onAbort = () => rejectPromise(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()).min(1),
});

/** Truncates to `CLIENT_NAME_MAX` characters (code points, as MySQL counts them). */
export function truncateClientName(name: string): string {
  return Array.from(name).slice(0, CLIENT_NAME_MAX).join("");
}

/** Fetches and validates a Client ID Metadata Document. Any failure is `OAuthError("invalid_client")`. */
export async function fetchClientMetadata(clientIdUrl: string, deps: CimdDeps = {}): Promise<ClientMetadata> {
  if (!isCimdClientId(clientIdUrl)) reject("client_id must be an https URL with a path");
  const url = new URL(clientIdUrl);
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");

  // One budget for DNS, connection, headers and body.
  const signal = AbortSignal.timeout(deps.timeoutMs ?? CIMD_TIMEOUT_MS);

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await untilAborted((deps.lookup ?? defaultLookup)(host), signal);
    } catch {
      reject("host does not resolve");
    }
  }
  if (addresses.length === 0) reject("host does not resolve");
  if (addresses.some(isPrivateAddress)) reject("host resolves to a non-public address");

  let text: string;
  let headers: Headers;
  try {
    const response = await (deps.fetch ?? fetch)(clientIdUrl, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      reject("redirects are not allowed");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      reject(`HTTP ${response.status}`);
    }
    headers = response.headers;
    text = await readTextLimited(response, CIMD_MAX_BYTES);
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    if (error instanceof BodyTooLargeError) reject("too large");
    reject("fetch failed");
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    reject("not valid JSON");
  }
  const parsed = documentSchema.safeParse(json);
  if (!parsed.success) reject("client_id, client_name and redirect_uris are required");
  const document = parsed.data;
  if (document.client_id !== clientIdUrl) reject("client_id does not match the document URL");

  const clientName = truncateClientName(document.client_name.trim());
  if (!clientName) reject("client_name is empty");
  // Only redirect URIs this server would accept are kept; the document is unusable without one.
  const redirectUris = [...new Set(document.redirect_uris.filter(isAllowedRedirectUri))].slice(0, MAX_REDIRECT_URIS);
  if (redirectUris.length === 0) reject("no acceptable redirect_uris");

  return {
    client_id: document.client_id,
    client_name: clientName,
    redirect_uris: redirectUris,
    cacheSeconds: cacheLifetimeSeconds(headers),
  };
}

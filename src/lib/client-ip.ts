import { headers } from "next/headers";

/**
 * The client address for rate limiting, from an X-Forwarded-For value. Proxies append the address they
 * saw, so the last entry is the one set by our proxy; the earlier ones come from the client and can be
 * anything. Without a proxy there is no header and every request shares one bucket.
 */
export function ipFromForwardedFor(forwarded: string | null | undefined): string {
  const last = forwarded?.split(",").at(-1)?.trim();
  return last || "local";
}

/** The client address of the current request (server components and actions). */
export async function clientIp(): Promise<string> {
  return ipFromForwardedFor((await headers()).get("x-forwarded-for"));
}

/** The client address of a route handler's request. */
export function requestIp(request: Request): string {
  return ipFromForwardedFor(request.headers.get("x-forwarded-for"));
}

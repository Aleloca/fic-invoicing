/**
 * Fresh sign-in for the OAuth authorization. The 12-hour panel session alone does not authorize an app:
 * the authorize page sends the admin through password + second factor with `next` set to the authorize
 * request, and the login then sets a short-lived signed marker bound to that exact request (its sha256).
 * The marker is spent by the consent (Allow or Deny) and only counts together with a valid panel session.
 */
import { cookies } from "next/headers";
import { OAUTH_FRESH_COOKIE, isAdmin, setCookie } from "../admin-session";
import { sha256Hex, signPayload, verifySigned } from "../crypto";
import { env } from "../env";
import { issuer } from "./config";

const PURPOSE = "oauth-fresh";
/** Fresh sign-in marker lifetime: 5 minutes. */
export const FRESH_TTL_SECONDS = 5 * 60;
/** Longest `next` accepted: it travels in the pending sign-in cookie. */
export const MAX_NEXT_LENGTH = 2048;

const AUTHORIZE_PATH = "/oauth/authorize";

/** Whether `next` is a same-origin authorize request (`/oauth/authorize?...`) the login may return to. */
export function isSafeNext(next: unknown): next is string {
  if (typeof next !== "string" || next.length > MAX_NEXT_LENGTH) return false;
  if (!next.startsWith(`${AUTHORIZE_PATH}?`)) return false;
  // No backslashes, whitespace, control characters or fragments: a canonical query string has none.
  if (/[\\#\s\u0000-\u001f\u007f]/.test(next)) return false;
  try {
    const base = new URL(issuer());
    const url = new URL(next, base);
    return url.origin === base.origin && url.pathname === AUTHORIZE_PATH;
  } catch {
    return false;
  }
}

/** After password + second factor: marks a fresh sign-in for this authorize request. */
export async function markFreshSignIn(next: string): Promise<void> {
  const exp = Math.floor(Date.now() / 1000) + FRESH_TTL_SECONDS;
  await setCookie(OAUTH_FRESH_COOKIE, signPayload(env.sessionSecret(), PURPOSE, { exp, next: sha256Hex(next) }), FRESH_TTL_SECONDS);
}

/** Whether a fresh sign-in was made for exactly this authorize request, within a valid panel session. */
export async function hasFreshSignIn(next: string): Promise<boolean> {
  const token = (await cookies()).get(OAUTH_FRESH_COOKIE)?.value;
  const payload = verifySigned<{ exp: number; next?: unknown }>(env.sessionSecret(), PURPOSE, token);
  if (!payload || payload.next !== sha256Hex(next)) return false;
  return isAdmin();
}

export async function consumeFreshSignIn(): Promise<void> {
  (await cookies()).delete(OAUTH_FRESH_COOKIE);
}

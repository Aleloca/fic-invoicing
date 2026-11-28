/** Shared by the token and revocation endpoints. */
import { RateLimiter } from "../rate-limit";
import { BodyTooLargeError, readTextLimited } from "../read-limited";

export const FORM_MAX_BYTES = 16 * 1024;

/** `POST /oauth/token` and `POST /oauth/revoke`: 30 requests per minute per client IP, each. */
export const tokenLimiter = new RateLimiter(30);
export const revokeLimiter = new RateLimiter(30);

export function oauthError(status: number, code: string, description: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { error: code, error_description: description },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

export function tooManyRequests(retryAfter: number): Response {
  return oauthError(429, "too_many_requests", `Too many requests, retry in ${retryAfter}s`, { "Retry-After": String(retryAfter) });
}

/** Parses a size-limited form-encoded body, or returns the error response to send. */
export async function readForm(request: Request): Promise<URLSearchParams | Response> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return oauthError(400, "invalid_request", "Content-Type must be application/x-www-form-urlencoded");
  }
  try {
    return new URLSearchParams(await readTextLimited(request, FORM_MAX_BYTES));
  } catch (e) {
    if (e instanceof BodyTooLargeError) return oauthError(400, "invalid_request", `The body is larger than ${FORM_MAX_BYTES} bytes`);
    throw e;
  }
}

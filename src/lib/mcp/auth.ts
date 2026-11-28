/** Bearer authentication of the MCP endpoint (RFC 6750 / RFC 9728) against the in-instance OAuth server. */
import { env } from "../env";
import { issuer, OAUTH_SCOPE } from "../oauth/config";
import { verifyAccessToken } from "../oauth/grants";
import { RateLimiter } from "../rate-limit";

let limiter: RateLimiter | null = null;

/** Per grant, `RATE_LIMIT_PER_MINUTE` requests per minute (same budget as the public API keys). */
function mcpRateLimiter(): RateLimiter {
  limiter ??= new RateLimiter(env.rateLimitPerMinute());
  return limiter;
}

/** The challenge never depends on the request URL: behind a proxy it would point at the internal host. */
function unauthorized(tokenSent: boolean): Response {
  let challenge = `Bearer resource_metadata="${issuer()}/.well-known/oauth-protected-resource", scope="${OAUTH_SCOPE}"`;
  if (tokenSent) challenge += ', error="invalid_token"';
  return Response.json(
    { error: tokenSent ? "invalid_token" : "unauthorized", error_description: "A valid access token is required" },
    { status: 401, headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" } },
  );
}

/** Returns the grant of a valid bearer access token, or the response to send (401, or 429 when rate limited). */
export async function authenticateMcp(request: Request): Promise<{ grantId: string } | Response> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return unauthorized(header.trim() !== "");

  const verified = await verifyAccessToken(match[1]);
  if (!verified) return unauthorized(true);

  const retryAfter = mcpRateLimiter().hit(verified.grantId);
  if (retryAfter > 0) {
    return new Response(`Too many requests, retry in ${retryAfter}s`, {
      status: 429,
      headers: { "Retry-After": String(retryAfter), "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return verified;
}

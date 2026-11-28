import { requestIp } from "@/lib/client-ip";
import { oauthError, readForm, revokeLimiter, tooManyRequests } from "@/lib/oauth/endpoint-utils";
import { revokeToken } from "@/lib/oauth/grants";

export const dynamic = "force-dynamic";

/** Token revocation (RFC 7009). Answers 200 whether or not the token existed. */
export async function POST(request: Request): Promise<Response> {
  const retryAfter = revokeLimiter.hit(requestIp(request));
  if (retryAfter > 0) return tooManyRequests(retryAfter);

  const form = await readForm(request);
  if (form instanceof Response) return form;
  const token = form.get("token");
  if (!token) return oauthError(400, "invalid_request", "token is required");

  try {
    await revokeToken(token);
  } catch (e) {
    console.error("OAuth revoke failed:", e instanceof Error ? e.name : "unknown error");
    return oauthError(500, "server_error", "Unexpected error");
  }
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}

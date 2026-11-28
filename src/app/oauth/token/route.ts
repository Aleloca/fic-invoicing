import { requestIp } from "@/lib/client-ip";
import { mcpResource } from "@/lib/oauth/config";
import { oauthError, readForm, tokenLimiter, tooManyRequests } from "@/lib/oauth/endpoint-utils";
import { OAuthError, exchangeCode, refreshTokens, type TokenSet } from "@/lib/oauth/grants";

export const dynamic = "force-dynamic";

/** Token endpoint (RFC 6749 section 3.2) for public clients: authorization_code and refresh_token grants. */
export async function POST(request: Request): Promise<Response> {
  const ip = requestIp(request);
  const retryAfter = tokenLimiter.hit(ip);
  if (retryAfter > 0) return tooManyRequests(retryAfter);

  const form = await readForm(request);
  if (form instanceof Response) return form;

  try {
    const grantType = form.get("grant_type");
    if (grantType !== "authorization_code" && grantType !== "refresh_token") {
      throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
    }
    const clientId = form.get("client_id");
    if (!clientId) throw new OAuthError("invalid_request", "client_id is required");
    const resource = form.get("resource");
    if (resource && resource !== mcpResource()) throw new OAuthError("invalid_target", "Unknown resource");

    let tokens: TokenSet;
    if (grantType === "authorization_code") {
      const code = form.get("code");
      const redirectUri = form.get("redirect_uri");
      const codeVerifier = form.get("code_verifier");
      if (!code || !redirectUri || !codeVerifier) {
        throw new OAuthError("invalid_request", "code, redirect_uri and code_verifier are required");
      }
      tokens = await exchangeCode({ code, clientId, redirectUri, codeVerifier, ip, resource });
    } else {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken) throw new OAuthError("invalid_request", "refresh_token is required");
      tokens = await refreshTokens({ refreshToken, clientId, ip });
    }
    return Response.json(tokens, { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch (e) {
    if (e instanceof OAuthError) return oauthError(400, e.code, e.message);
    console.error("OAuth token endpoint failed:", e instanceof Error ? e.name : "unknown error");
    return oauthError(500, "server_error", "Unexpected error");
  }
}

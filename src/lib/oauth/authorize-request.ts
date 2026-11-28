/**
 * The authorization request of `GET /oauth/authorize` (OAuth 2.1, RFC 9207 `iss`, RFC 8707 `resource`).
 *
 * The client and its redirect URI are checked first: when either is wrong the error is shown on a page
 * and never sent anywhere (RFC 6749 §4.1.2.1). Every later error goes back to the client's redirect URI.
 */
import { factorState } from "../admin-security";
import { clientIp } from "../client-ip";
import { RateLimiter } from "../rate-limit";
import { isCimdClientId } from "./cimd";
import { resolveClient } from "./clients";
import { OAUTH_SCOPE, issuer, mcpResource } from "./config";
import { MAX_NEXT_LENGTH, hasFreshSignIn } from "./fresh-auth";
import { OAuthError, type OAuthErrorCode } from "./grants";
import { matchRedirectUri } from "./redirect-uri";

export interface AuthorizeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scope: typeof OAUTH_SCOPE;
  /** The RFC 8707 resource of the request (always the MCP resource), or null when absent. */
  resource: string | null;
}

/**
 * An invalid authorization request. When `redirectable`, it is reported to `redirectUri` (a URI
 * registered by the client); otherwise it is shown on the error page.
 */
export class AuthorizeError extends OAuthError {
  constructor(
    code: OAuthErrorCode,
    message: string,
    public readonly redirectable: boolean,
    public readonly redirectUri: string | null = null,
    public readonly state: string | null = null,
  ) {
    super(code, message);
    this.name = "AuthorizeError";
  }
}

/**
 * Authorize requests (page loads and consent decisions) per client IP and minute. Checked before the
 * client is resolved, because resolving a CIMD client fetches its metadata document.
 */
export const authorizeLimiter = new RateLimiter(30);

/** S256 challenge: base64url of a sha256 digest. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATE_LENGTH = 1024;

/** The single value of a parameter; null when absent, `undefined` when repeated (RFC 6749 §3.1). */
function single(params: URLSearchParams, name: string): string | null | undefined {
  const values = params.getAll(name);
  if (values.length > 1) return undefined;
  return values[0] ?? null;
}

/** Validates an authorization request. Throws `AuthorizeError`. */
export async function parseAuthorizeRequest(params: URLSearchParams): Promise<AuthorizeRequest> {
  if (authorizeLimiter.hit(`authorize:${await clientIp()}`) > 0) {
    throw new AuthorizeError("temporarily_unavailable", "Too many authorization requests. Try again in a minute.", false);
  }

  const clientId = single(params, "client_id");
  if (!clientId) throw new AuthorizeError("invalid_request", "The request does not name the app (client_id).", false);
  let client;
  try {
    client = await resolveClient(clientId);
  } catch (error) {
    if (error instanceof OAuthError) {
      throw new AuthorizeError("invalid_client", "The app asking for access is not known to this instance.", false);
    }
    throw error;
  }

  const redirectUri = single(params, "redirect_uri");
  if (!redirectUri || !matchRedirectUri(client.redirectUris, redirectUri)) {
    throw new AuthorizeError("invalid_request", "The app sent a return address it did not register (redirect_uri).", false);
  }

  const rawState = single(params, "state");
  const state = typeof rawState === "string" && rawState.length > 0 ? rawState : null;
  const fail = (code: OAuthErrorCode, message: string): never => {
    throw new AuthorizeError(code, message, true, redirectUri, state);
  };
  if (rawState === undefined) fail("invalid_request", "state is repeated");
  if (state && state.length > MAX_STATE_LENGTH) fail("invalid_request", "state is too long");

  const responseType = single(params, "response_type");
  if (responseType === undefined || !responseType) fail("invalid_request", "response_type is required");
  if (responseType !== "code") fail("unsupported_response_type", "Only response_type=code is supported");

  const codeChallenge = single(params, "code_challenge");
  if (!codeChallenge || !CHALLENGE.test(codeChallenge)) fail("invalid_request", "A PKCE code_challenge is required");
  if (single(params, "code_challenge_method") !== "S256") fail("invalid_request", "code_challenge_method must be S256");

  const scope = single(params, "scope");
  if (scope === undefined) fail("invalid_scope", "scope is repeated");
  const scopes = (scope ?? "").split(" ").filter(Boolean);
  if (!scopes.every((s) => s === OAUTH_SCOPE)) fail("invalid_scope", `The only scope is ${OAUTH_SCOPE}`);

  const resources = params.getAll("resource");
  if (resources.length > 1 || (resources.length === 1 && resources[0] !== mcpResource())) {
    fail("invalid_target", `resource must be ${mcpResource()}`);
  }

  return {
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge: codeChallenge!,
    state,
    scope: OAUTH_SCOPE,
    resource: resources[0] ?? null,
  };
}

/** The redirect URI with response parameters added (its own query is kept), plus `iss` (RFC 9207). */
export function clientRedirect(redirectUri: string, values: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value !== null) url.searchParams.set(key, value);
  url.searchParams.set("iss", issuer());
  return url.toString();
}

export function errorRedirect(error: AuthorizeError): string {
  return clientRedirect(error.redirectUri!, { error: error.code, error_description: error.message, state: error.state });
}

/** The authorize page URL (path and canonical query) for these parameters. */
export function authorizePath(params: URLSearchParams): string {
  return `/oauth/authorize?${params.toString()}`;
}

export function loginUrl(next: string): string {
  return `/admin/login?next=${encodeURIComponent(next)}`;
}

export type AuthorizeDecision =
  | { kind: "error"; message: string }
  | { kind: "redirect"; url: string }
  | { kind: "needs_2fa" }
  | { kind: "login"; url: string }
  | { kind: "consent"; request: AuthorizeRequest; query: string; clientHost: string | null; redirectHost: string };

/** What `GET /oauth/authorize` does with these parameters. */
export async function authorizeDecision(params: URLSearchParams): Promise<AuthorizeDecision> {
  let request: AuthorizeRequest;
  try {
    request = await parseAuthorizeRequest(params);
  } catch (error) {
    if (!(error instanceof AuthorizeError)) throw error;
    return error.redirectable ? { kind: "redirect", url: errorRedirect(error) } : { kind: "error", message: error.message };
  }

  if (!(await factorState()).enabled) return { kind: "needs_2fa" };

  const next = authorizePath(params);
  if (next.length > MAX_NEXT_LENGTH) return { kind: "error", message: "The authorization request is too long." };
  if (!(await hasFreshSignIn(next))) return { kind: "login", url: loginUrl(next) };

  return {
    kind: "consent",
    request,
    query: params.toString(),
    clientHost: isCimdClientId(request.clientId) ? new URL(request.clientId).host : null,
    redirectHost: new URL(request.redirectUri).host,
  };
}

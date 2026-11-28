/**
 * Configuration of the OAuth 2.1 authorization server that protects the MCP endpoint.
 * The instance is both the authorization server and the resource server.
 */
import { hmac } from "../crypto";
import { env } from "../env";

/** The only scope: full admin access. */
export const OAUTH_SCOPE = "admin";

/** Access token lifetime. */
export const ACCESS_TTL_S = 3600;
/** A grant expires after this long without use (sliding). */
export const GRANT_IDLE_TTL_S = 30 * 86400;
/** Authorization code lifetime. */
export const CODE_TTL_S = 60;

export function issuer(): string {
  return env.publicBaseUrl();
}

/** Canonical URI of the MCP resource (RFC 8707 / RFC 9728). */
export function mcpResource(): string {
  return `${env.publicBaseUrl()}/api/mcp`;
}

/** MAC of the admin password, stored on each grant: changing ADMIN_PASSWORD or SESSION_SECRET invalidates grants. */
export function passwordMac(): string {
  return hmac(env.sessionSecret(), "oauth-password", env.adminPassword());
}

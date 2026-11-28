/**
 * How OAuth clients are known: Client ID Metadata Documents (a URL client_id, fetched and cached in
 * `oauth_clients` until `cacheUntil`) or Dynamic Client Registration (RFC 7591, rows created by
 * `POST /oauth/register`). All clients are public (no secret, PKCE only).
 */
import { Prisma } from "@prisma/client";
import { randomToken } from "../crypto";
import { prisma } from "../prisma";
import { RateLimiter } from "../rate-limit";
import { CLIENT_NAME_MAX, fetchClientMetadata, isCimdClientId, type CimdDeps } from "./cimd";
import { OAuthError } from "./grants";
import { MAX_REDIRECT_URI_LENGTH, isAllowedRedirectUri } from "./redirect-uri";

export interface ResolvedClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export interface ClientRegistration {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: string[];
  response_types: string[];
  client_id_issued_at: number;
}

/** RFC 7591 §3.2.2 error codes. */
export class ClientRegistrationError extends Error {
  constructor(
    public readonly code: "invalid_redirect_uri" | "invalid_client_metadata",
    message: string,
  ) {
    super(message);
    this.name = "ClientRegistrationError";
  }
}

/** `POST /oauth/register`: 10 registrations per minute per client IP. */
export const registrationLimiter = new RateLimiter(10);

const MAX_REDIRECT_URIS = 10;
/** `oauth_clients.clientId` is a VARCHAR(512). */
const CLIENT_ID_MAX = 512;
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const RESPONSE_TYPES = ["code"];
const DEFAULT_CLIENT_NAME = "Unnamed client";

function toResolved(row: { clientId: string; clientName: string; redirectUris: unknown }): ResolvedClient {
  const uris = Array.isArray(row.redirectUris) ? row.redirectUris.filter((u): u is string => typeof u === "string") : [];
  return { clientId: row.clientId, clientName: row.clientName, redirectUris: uris };
}

/**
 * Looks up a client. A URL client_id is a CIMD client: served from the cache while `cacheUntil` is in the
 * future, otherwise fetched again (a failed refetch fails; a stale document is never served). Any other
 * client_id must be a registered DCR client. Unknown → `OAuthError("invalid_client")`.
 */
export async function resolveClient(clientId: string, deps?: CimdDeps): Promise<ResolvedClient> {
  if (!clientId || clientId.length > CLIENT_ID_MAX) throw new OAuthError("invalid_client", "Unknown client");
  if (isCimdClientId(clientId)) {
    const cached = await prisma.oAuthClient.findUnique({ where: { clientId } });
    if (cached && cached.kind === "CIMD" && cached.cacheUntil && cached.cacheUntil.getTime() > Date.now()) {
      return toResolved(cached);
    }
    const document = await fetchClientMetadata(clientId, deps);
    const fetchedAt = new Date();
    const data = {
      kind: "CIMD" as const,
      clientName: document.client_name,
      redirectUris: document.redirect_uris,
      fetchedAt,
      cacheUntil: new Date(fetchedAt.getTime() + document.cacheSeconds * 1000),
    };
    try {
      await prisma.oAuthClient.upsert({ where: { clientId }, create: { clientId, ...data }, update: data });
    } catch (error) {
      // Prisma's upsert is read-then-insert here: a concurrent first resolve may have inserted the row in
      // between. Write this fetch's result over it.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      await prisma.oAuthClient.update({ where: { clientId }, data });
    }
    return { clientId, clientName: document.client_name, redirectUris: document.redirect_uris };
  }

  const row = await prisma.oAuthClient.findUnique({ where: { clientId } });
  if (!row || row.kind !== "DCR") throw new OAuthError("invalid_client", "Unknown client");
  return toResolved(row);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Registers a public client (RFC 7591). Throws `ClientRegistrationError` on invalid metadata. */
export async function registerClient(body: unknown): Promise<ClientRegistration> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ClientRegistrationError("invalid_client_metadata", "The body must be a JSON object");
  }
  const metadata = body as Record<string, unknown>;

  const redirectUris = metadata.redirect_uris;
  if (!isStringArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    throw new ClientRegistrationError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`);
  }
  const invalid = redirectUris.find((uri) => !isAllowedRedirectUri(uri));
  if (invalid !== undefined) {
    throw new ClientRegistrationError(
      "invalid_redirect_uri",
      `Redirect URIs must be https or http://localhost / http://127.0.0.1, at most ${MAX_REDIRECT_URI_LENGTH} characters`,
    );
  }

  let clientName = DEFAULT_CLIENT_NAME;
  if (metadata.client_name !== undefined) {
    if (typeof metadata.client_name !== "string") {
      throw new ClientRegistrationError("invalid_client_metadata", "client_name must be a string");
    }
    const trimmed = metadata.client_name.trim();
    if (Array.from(trimmed).length > CLIENT_NAME_MAX) {
      throw new ClientRegistrationError("invalid_client_metadata", `client_name is longer than ${CLIENT_NAME_MAX} characters`);
    }
    if (trimmed) clientName = trimmed;
  }

  const authMethod = metadata.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== "none") {
    throw new ClientRegistrationError("invalid_client_metadata", 'Only public clients are supported (token_endpoint_auth_method "none")');
  }
  for (const [field, allowed] of [
    ["grant_types", GRANT_TYPES],
    ["response_types", RESPONSE_TYPES],
  ] as const) {
    const value = metadata[field];
    if (value !== undefined && (!isStringArray(value) || !value.every((v) => allowed.includes(v)))) {
      throw new ClientRegistrationError("invalid_client_metadata", `${field} may only contain ${allowed.join(", ")}`);
    }
  }

  const uniqueUris = [...new Set(redirectUris)];
  const row = await prisma.oAuthClient.create({
    data: { clientId: `dcr_${randomToken(24)}`, kind: "DCR", clientName, redirectUris: uniqueUris },
  });
  return {
    client_id: row.clientId,
    client_name: row.clientName,
    redirect_uris: uniqueUris,
    token_endpoint_auth_method: "none",
    grant_types: GRANT_TYPES,
    response_types: RESPONSE_TYPES,
    client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
  };
}

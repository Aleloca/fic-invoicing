/**
 * Authorization codes, grants and tokens of the OAuth server that protects the MCP endpoint.
 *
 * Codes and tokens are opaque random strings; only their sha256 is stored. A grant is one authorization
 * (one consent): it is valid while not revoked, used within the last 30 days, and issued under the current
 * `sessionVersion` and admin password. Refresh tokens rotate: presenting a rotated one again revokes the
 * whole grant (RFC 9700 §4.14). Rotation runs inside a transaction holding a row lock
 * (`SELECT ... FOR UPDATE`), so two concurrent refreshes with the same token serialize and the second one
 * is treated as reuse.
 */
import type { Prisma } from "@prisma/client";
import { sessionVersion } from "../admin-security";
import { randomToken, safeEqual, sha256Hex } from "../crypto";
import { prisma } from "../prisma";
import { ACCESS_TTL_S, CODE_TTL_S, GRANT_IDLE_TTL_S, OAUTH_SCOPE, passwordMac } from "./config";
import { verifyS256 } from "./pkce";

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "invalid_target"
  | "access_denied"
  | "unsupported_response_type"
  | "invalid_scope"
  | "temporarily_unavailable";

export class OAuthError extends Error {
  constructor(
    public readonly code: OAuthErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "OAuthError";
  }
}

export interface TokenSet {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** `lastUsedAt` (and the sliding expiry) is written at most this often by access token checks. */
const LAST_USED_RESOLUTION_MS = 60_000;
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

/** The current values a grant must have been issued under. */
interface Current {
  sessionVersion: number;
  passwordMac: string;
}

async function current(): Promise<Current> {
  return { sessionVersion: await sessionVersion(), passwordMac: passwordMac() };
}

interface GrantState {
  sessionVersion: number;
  passwordMac: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

function grantUsable(grant: GrantState, now: Date, cur: Current): boolean {
  return (
    grant.revokedAt === null &&
    grant.expiresAt.getTime() > now.getTime() &&
    Number(grant.sessionVersion) === cur.sessionVersion &&
    safeEqual(grant.passwordMac, cur.passwordMac)
  );
}

function grantExpiry(now: Date): Date {
  return new Date(now.getTime() + GRANT_IDLE_TTL_S * 1000);
}

/** Creates an access + refresh token pair for a grant. */
async function issueTokens(tx: Prisma.TransactionClient, grantId: string, now: Date): Promise<TokenSet> {
  const access = randomToken(32);
  const refresh = randomToken(32);
  await tx.oAuthToken.createMany({
    data: [
      { grantId, kind: "ACCESS", tokenHash: sha256Hex(access), expiresAt: new Date(now.getTime() + ACCESS_TTL_S * 1000) },
      { grantId, kind: "REFRESH", tokenHash: sha256Hex(refresh), expiresAt: grantExpiry(now) },
    ],
  });
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: OAUTH_SCOPE };
}

async function revokeInTx(tx: Prisma.TransactionClient, grantId: string, now: Date): Promise<void> {
  await tx.oAuthGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { revokedAt: now } });
}

/**
 * The transactions below return failures instead of throwing them, so that writes made before the
 * failure (marking a code used, revoking a grant on reuse) are committed.
 */
type Outcome = { ok: TokenSet } | { error: OAuthError };

function fail(message: string, code: OAuthErrorCode = "invalid_grant"): Outcome {
  return { error: new OAuthError(code, message) };
}

function unwrap(outcome: Outcome): TokenSet {
  if ("error" in outcome) throw outcome.error;
  return outcome.ok;
}

/**
 * Stores a single-use authorization code (60 s) and returns it in plaintext. The code is bound to the
 * current `sessionVersion` and admin password: if either changes before the exchange, the exchange fails.
 */
export async function issueCode(input: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string | null;
}): Promise<string> {
  const code = randomToken(32);
  const cur = await current();
  await prisma.oAuthCode.create({
    data: {
      codeHash: sha256Hex(code),
      clientId: input.clientId,
      clientName: input.clientName,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      resource: input.resource ?? null,
      sessionVersion: cur.sessionVersion,
      passwordMac: cur.passwordMac,
      expiresAt: new Date(Date.now() + CODE_TTL_S * 1000),
    },
  });
  return code;
}

interface CodeRow {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
  sessionVersion: number;
  passwordMac: string;
  expiresAt: Date;
  usedAt: Date | null;
  grantId: string | null;
}

/**
 * Exchanges an authorization code for a token pair, creating the grant. A code is consumed by its first
 * presentation, valid or not; presenting it again revokes the grant it created. The grant inherits the
 * `sessionVersion` and password MAC stamped on the code at consent time, which must still be current.
 */
export async function exchangeCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  ip: string | null;
  /** RFC 8707 resource sent to the token endpoint; must equal the one of the authorization request. */
  resource?: string | null;
}): Promise<TokenSet> {
  const hash = sha256Hex(input.code);
  const cur = await current();
  const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
    const rows = await tx.$queryRaw<CodeRow[]>`
      SELECT id, clientId, clientName, redirectUri, codeChallenge, resource, sessionVersion, passwordMac,
             expiresAt, usedAt, grantId
      FROM oauth_codes WHERE codeHash = ${hash} FOR UPDATE`;
    const code = rows[0];
    const now = new Date();
    if (!code) return fail("Unknown authorization code");
    if (code.usedAt) {
      if (code.grantId) await revokeInTx(tx, code.grantId, now);
      return fail("Authorization code already used");
    }
    await tx.oAuthCode.update({ where: { id: code.id }, data: { usedAt: now } });

    if (code.expiresAt.getTime() <= now.getTime()) return fail("Authorization code expired");
    if (code.clientId !== input.clientId) return fail("Authorization code issued to another client");
    if (code.redirectUri !== input.redirectUri) return fail("redirect_uri does not match the authorization request");
    if (!verifyS256(input.codeVerifier, code.codeChallenge)) return fail("Invalid code_verifier");
    if (!grantUsable({ ...code, revokedAt: null }, now, cur)) {
      return fail("The authorization is no longer valid: sign in and authorize again");
    }
    if (code.resource && input.resource && code.resource !== input.resource) {
      return fail("resource does not match the authorization request", "invalid_target");
    }

    const grant = await tx.oAuthGrant.create({
      data: {
        clientId: code.clientId,
        clientName: code.clientName,
        sessionVersion: Number(code.sessionVersion),
        passwordMac: code.passwordMac,
        lastUsedAt: now,
        lastIp: input.ip,
        expiresAt: grantExpiry(now),
      },
    });
    await tx.oAuthCode.update({ where: { id: code.id }, data: { grantId: grant.id } });
    return { ok: await issueTokens(tx, grant.id, now) };
  }, TX_OPTIONS);
  return unwrap(outcome);
}

interface RefreshRow extends GrantState {
  id: string;
  tokenExpiresAt: Date;
  rotatedAt: Date | null;
  grantId: string;
  clientId: string;
}

/** Rotates a refresh token. Presenting an already rotated token revokes the whole grant. */
export async function refreshTokens(input: { refreshToken: string; clientId: string; ip: string | null }): Promise<TokenSet> {
  const hash = sha256Hex(input.refreshToken);
  const cur = await current();
  const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
    // Locks the token and its grant: a concurrent refresh with the same token waits here and then sees
    // it rotated.
    const rows = await tx.$queryRaw<RefreshRow[]>`
      SELECT t.id, t.expiresAt AS tokenExpiresAt, t.rotatedAt, g.id AS grantId, g.clientId,
             g.sessionVersion, g.passwordMac, g.expiresAt, g.revokedAt
      FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grantId
      WHERE t.tokenHash = ${hash} AND t.kind = 'REFRESH' FOR UPDATE`;
    const row = rows[0];
    const now = new Date();
    if (!row) return fail("Unknown refresh token");
    if (row.rotatedAt) {
      await revokeInTx(tx, row.grantId, now);
      return fail("Refresh token already used");
    }
    if (row.clientId !== input.clientId) return fail("Refresh token issued to another client");
    if (!grantUsable(row, now, cur)) return fail("The authorization is no longer valid");
    if (row.tokenExpiresAt.getTime() <= now.getTime()) return fail("Refresh token expired");

    await tx.oAuthToken.update({ where: { id: row.id }, data: { rotatedAt: now } });
    await tx.oAuthGrant.update({
      where: { id: row.grantId },
      data: { lastUsedAt: now, lastIp: input.ip, expiresAt: grantExpiry(now) },
    });
    return { ok: await issueTokens(tx, row.grantId, now) };
  }, TX_OPTIONS);
  return unwrap(outcome);
}

/** Checks a bearer access token. Returns its grant, or null if the token or its grant is not valid. */
export async function verifyAccessToken(token: string): Promise<{ grantId: string } | null> {
  if (!token) return null;
  const row = await prisma.oAuthToken.findUnique({ where: { tokenHash: sha256Hex(token) }, include: { grant: true } });
  const now = new Date();
  if (!row || row.kind !== "ACCESS" || row.expiresAt.getTime() <= now.getTime()) return null;
  if (!grantUsable(row.grant, now, await current())) return null;

  const lastUsed = row.grant.lastUsedAt?.getTime() ?? 0;
  if (now.getTime() - lastUsed >= LAST_USED_RESOLUTION_MS) {
    await prisma.oAuthGrant.updateMany({
      where: { id: row.grantId, revokedAt: null },
      data: { lastUsedAt: now, expiresAt: grantExpiry(now) },
    });
  }
  return { grantId: row.grantId };
}

/** RFC 7009: revokes the grant of an access or refresh token. Unknown tokens are ignored. */
export async function revokeToken(token: string): Promise<void> {
  if (!token) return;
  const row = await prisma.oAuthToken.findUnique({ where: { tokenHash: sha256Hex(token) }, select: { grantId: true } });
  if (!row) return;
  await prisma.oAuthGrant.updateMany({ where: { id: row.grantId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export interface GrantSummary {
  id: string;
  clientName: string;
  clientId: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  lastIp: string | null;
}

/** Grants that still work, newest first. */
export async function listGrants(): Promise<GrantSummary[]> {
  const now = new Date();
  const cur = await current();
  const grants = await prisma.oAuthGrant.findMany({
    where: { revokedAt: null, expiresAt: { gt: now }, sessionVersion: cur.sessionVersion },
    orderBy: { createdAt: "desc" },
  });
  return grants
    .filter((grant) => safeEqual(grant.passwordMac, cur.passwordMac))
    .map(({ id, clientName, clientId, createdAt, lastUsedAt, lastIp }) => ({
      id,
      clientName,
      clientId,
      createdAt,
      lastUsedAt,
      lastIp,
    }));
}

/** Revokes a grant, and burns the pending (unused) codes of the same client so no new grant follows. */
export async function revokeGrant(id: string): Promise<void> {
  const now = new Date();
  const grant = await prisma.oAuthGrant.findUnique({ where: { id }, select: { clientId: true } });
  if (!grant) return;
  await prisma.$transaction([
    prisma.oAuthGrant.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } }),
    prisma.oAuthCode.updateMany({ where: { clientId: grant.clientId, usedAt: null }, data: { usedAt: now } }),
  ]);
}

/** Revokes every grant and burns every pending code. */
export async function revokeAllGrants(): Promise<void> {
  const now = new Date();
  await prisma.$transaction([
    prisma.oAuthGrant.updateMany({ where: { revokedAt: null }, data: { revokedAt: now } }),
    prisma.oAuthCode.updateMany({ where: { usedAt: null }, data: { usedAt: now } }),
  ]);
}

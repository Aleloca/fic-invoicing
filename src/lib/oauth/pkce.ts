/** PKCE (RFC 7636). Only the S256 method is supported. */
import { createHash } from "node:crypto";
import { safeEqual } from "../crypto";

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function verifyS256(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return safeEqual(computed, challenge);
}

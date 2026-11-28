import { describe, expect, it } from "vitest";
import {
  ACCESS_TTL_S,
  CODE_TTL_S,
  GRANT_IDLE_TTL_S,
  OAUTH_SCOPE,
  issuer,
  mcpResource,
  passwordMac,
} from "@/lib/oauth/config";
import { verifyS256 } from "@/lib/oauth/pkce";
import { isAllowedRedirectUri, matchRedirectUri } from "@/lib/oauth/redirect-uri";

describe("OAuth config", () => {
  it("derives issuer and resource from PUBLIC_BASE_URL", () => {
    expect(issuer()).toBe("http://localhost:3000");
    expect(mcpResource()).toBe("http://localhost:3000/api/mcp");
    expect(OAUTH_SCOPE).toBe("admin");
    expect(ACCESS_TTL_S).toBe(3600);
    expect(GRANT_IDLE_TTL_S).toBe(30 * 86400);
    expect(CODE_TTL_S).toBe(60);
  });

  it("binds the password MAC to ADMIN_PASSWORD", () => {
    const before = passwordMac();
    const saved = process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD = "another-password";
    try {
      expect(passwordMac()).not.toBe(before);
    } finally {
      process.env.ADMIN_PASSWORD = saved;
    }
    expect(passwordMac()).toBe(before);
  });
});

describe("PKCE S256", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  it("accepts the RFC 7636 appendix B vector", () => {
    expect(verifyS256(verifier, challenge)).toBe(true);
  });

  it("rejects a wrong verifier", () => {
    expect(verifyS256(verifier.replace("d", "e"), challenge)).toBe(false);
  });

  it("rejects a verifier shorter than 43 characters", () => {
    expect(verifyS256(verifier.slice(0, 42), challenge)).toBe(false);
  });

  it("rejects a verifier with characters outside the unreserved set", () => {
    expect(verifyS256(`${verifier.slice(0, 42)}+`, challenge)).toBe(false);
    expect(verifyS256("a".repeat(129), challenge)).toBe(false);
  });
});

describe("redirect URI matching", () => {
  it("matches a loopback URI on any port", () => {
    expect(matchRedirectUri(["http://localhost:1234/callback"], "http://localhost:55555/callback")).toBe(true);
    expect(matchRedirectUri(["http://127.0.0.1/callback"], "http://127.0.0.1:8080/callback")).toBe(true);
  });

  it("requires the same loopback host", () => {
    expect(matchRedirectUri(["http://localhost/callback"], "http://127.0.0.1:5/callback")).toBe(false);
  });

  it("requires the same loopback path", () => {
    expect(matchRedirectUri(["http://localhost:1234/callback"], "http://localhost:1/other")).toBe(false);
  });

  it("matches other URIs exactly", () => {
    expect(matchRedirectUri(["https://a.example/cb"], "https://a.example/cb")).toBe(true);
    expect(matchRedirectUri(["https://a.example/cb"], "https://a.example/cb?x=1")).toBe(false);
    expect(matchRedirectUri(["https://a.example:8443/cb"], "https://a.example:9443/cb")).toBe(false);
    expect(matchRedirectUri(["https://localhost:1/cb"], "https://localhost:2/cb")).toBe(false);
  });

  it("rejects unparsable URIs", () => {
    expect(matchRedirectUri(["http://localhost/cb"], "not a url")).toBe(false);
    expect(matchRedirectUri([], "http://localhost/cb")).toBe(false);
  });

  it("allows only loopback http or https redirect URIs", () => {
    expect(isAllowedRedirectUri("http://localhost:3333/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1/callback")).toBe(true);
    expect(isAllowedRedirectUri("https://app.example/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://app.example/callback")).toBe(false);
    expect(isAllowedRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedRedirectUri("custom-scheme://callback")).toBe(false);
    expect(isAllowedRedirectUri("https://app.example/cb#frag")).toBe(false);
    expect(isAllowedRedirectUri("https://user:pass@app.example/cb")).toBe(false);
    expect(isAllowedRedirectUri("not a url")).toBe(false);
  });
});

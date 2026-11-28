/**
 * Redirect URI rules. Loopback URIs (`http://localhost`, `http://127.0.0.1`) match a registered loopback
 * URI with the same scheme, host, path and query on any port (RFC 8252 §7.3); every other URI must match
 * exactly.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Longest redirect URI a client may register. */
export const MAX_REDIRECT_URI_LENGTH = 2048;

/** Whether a client may register this redirect URI: loopback http or https, no fragment or credentials, ≤ 2 KB. */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length > MAX_REDIRECT_URI_LENGTH) return false;
  const url = parse(uri);
  if (!url) return false;
  if (url.hash || uri.includes("#") || url.username || url.password) return false;
  return url.protocol === "https:" || isLoopback(url);
}

export function matchRedirectUri(registered: string[], requested: string): boolean {
  const url = parse(requested);
  if (!url || url.hash || requested.includes("#")) return false;
  return registered.some((candidate) => {
    if (candidate === requested) return true;
    if (!isLoopback(url)) return false;
    const reg = parse(candidate);
    return (
      reg !== null &&
      isLoopback(reg) &&
      reg.hostname === url.hostname &&
      reg.pathname === url.pathname &&
      reg.search === url.search &&
      !reg.username &&
      !reg.password &&
      !url.username &&
      !url.password
    );
  });
}

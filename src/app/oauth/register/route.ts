import { requestIp } from "@/lib/client-ip";
import { ClientRegistrationError, registerClient, registrationLimiter } from "@/lib/oauth/clients";
import { BodyTooLargeError, readTextLimited } from "@/lib/read-limited";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;

const NO_STORE = { "Cache-Control": "no-store" };

function error(status: number, code: string, description: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: code, error_description: description }, { status, headers: { ...NO_STORE, ...headers } });
}

/** Dynamic Client Registration (RFC 7591) for public clients. */
export async function POST(request: Request): Promise<Response> {
  const retryAfter = registrationLimiter.hit(requestIp(request));
  if (retryAfter > 0) {
    return error(429, "too_many_requests", `Too many registrations, retry in ${retryAfter}s`, { "Retry-After": String(retryAfter) });
  }

  let body: unknown;
  try {
    body = JSON.parse(await readTextLimited(request, MAX_BODY_BYTES));
  } catch (e) {
    if (e instanceof BodyTooLargeError) return error(400, "invalid_client_metadata", `The body is larger than ${MAX_BODY_BYTES} bytes`);
    return error(400, "invalid_client_metadata", "The body must be JSON");
  }

  try {
    return Response.json(await registerClient(body), { status: 201, headers: NO_STORE });
  } catch (e) {
    if (e instanceof ClientRegistrationError) return error(400, e.code, e.message);
    throw e;
  }
}

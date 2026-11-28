import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DELETE, GET, POST } from "@/app/api/mcp/route";
import { exchangeCode, issueCode } from "@/lib/oauth/grants";

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const CLIENT = "https://client.example/oauth/metadata.json";
const REDIRECT = "http://localhost:4567/callback";

export const MCP_URL = "http://localhost:3000/api/mcp";

/** A valid access token for the MCP resource, through the real code + PKCE exchange. */
export async function mintAccessToken(): Promise<string> {
  const code = await issueCode({
    clientId: CLIENT,
    clientName: "Test client",
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    resource: MCP_URL,
  });
  const tokens = await exchangeCode({ code, clientId: CLIENT, redirectUri: REDIRECT, codeVerifier: VERIFIER, ip: "10.0.0.1" });
  return tokens.access_token;
}

/** Routes a fetch to the `/api/mcp` route handlers, without a network. */
export async function mcpFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  switch (request.method) {
    case "POST":
      return POST(request);
    case "GET":
      return GET(request);
    case "DELETE":
      return DELETE(request);
    default:
      return new Response(null, { status: 405 });
  }
}

/** An SDK client connected to the route handlers with the given bearer token. */
export async function mcpClient(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: mcpFetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

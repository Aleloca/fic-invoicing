import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateMcp } from "@/lib/mcp/auth";
import { createMcpServer } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";

/**
 * Streamable HTTP in stateless mode: a new server and transport per request, no session ids, JSON responses
 * (no SSE). Uses the SDK's web-standard transport, which works directly on Fetch API Request/Response.
 */
async function handle(request: Request): Promise<Response> {
  const auth = await authenticateMcp(request);
  if (auth instanceof Response) return auth;

  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export const POST = handle;
export const DELETE = handle;

/**
 * A stateless server has nothing to push on a standalone SSE stream: the transport would hold a GET open
 * forever for a server that is thrown away. 405 tells the client there is no GET stream (MCP Streamable HTTP,
 * "Listening for messages from the server"); authentication still runs first.
 */
export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateMcp(request);
  if (auth instanceof Response) return auth;
  return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
}

import { metadataResponse, protectedResourceMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

/** RFC 9728 path-suffixed form for the resource `/api/mcp`. */
export function GET(): Response {
  return metadataResponse(protectedResourceMetadata());
}

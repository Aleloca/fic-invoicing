import { metadataResponse, protectedResourceMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return metadataResponse(protectedResourceMetadata());
}

import { getOverview } from "../../admin/overview";
import { apiGuideMarkdown } from "../../api-guide";
import { env } from "../../env";
import { defineTool, type ToolDef } from "../define";

export const tools: ToolDef[] = [
  defineTool({
    name: "get_overview",
    title: "Instance overview",
    description:
      "Status of the instance: projects with readiness (connection state, missing configuration, dry run or live), " +
      "Fatture in Cloud accounts needing reconnection, failed invoices, provisional invoices waiting for their amount " +
      "for more than 24 hours and Apple reports waiting. Call it first.",
    input: {},
    kind: "read",
    run: () => getOverview(),
  }),
  defineTool({
    name: "get_api_guide",
    title: "API integration guide",
    description: "The Markdown guide of the public invoicing API of this instance, to write an app's integration.",
    input: {},
    kind: "read",
    run: async () => ({ markdown: apiGuideMarkdown(env.publicBaseUrl()) }),
  }),
];

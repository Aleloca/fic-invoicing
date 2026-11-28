/** The MCP server of the admin panel: a fresh instance per request (stateless Streamable HTTP). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pkg from "../../../package.json";
import { registerTools, type ToolDef } from "./define";
import { tools as appleTools } from "./tools/apple";
import { tools as companyTools } from "./tools/companies";
import { tools as ficTools } from "./tools/fic";
import { tools as invoiceTools } from "./tools/invoices";
import { tools as overviewTools } from "./tools/overview";
import { tools as projectTools } from "./tools/projects";
import { tools as securityTools } from "./tools/security";

/** Every tool exposed by the server. Later tool modules are appended here. */
export const ALL_TOOLS: ToolDef[] = [...overviewTools, ...projectTools, ...ficTools, ...companyTools, ...invoiceTools, ...appleTools, ...securityTools];

// Content required by docs/superpowers/specs/2026-11-28-mcp-plugin-design.md, section 3 (server `instructions`).
const INSTRUCTIONS = [
  "This server administers a fic-invoicing instance, which issues Italian electronic invoices through Fatture in Cloud (FIC).",
  "Domain: FIC accounts (OAuth connections) contain companies; each project (an app invoicing through the API) uses one company; invoices belong to projects.",
  "Apple accounts invoice App Store sales the same way, on a company of their own.",
  "Start with get_overview to see what is configured and what is missing.",
  "Fiscal choices (fiscal regime, VAT types, stamp duty, statements, payment methods) belong to the user: show the real options and ask, never pick them yourself.",
  "Projects and Apple accounts start in dry run: invoices are validated by FIC but nothing is created.",
  "Go live (set_project_live and similar tools) only when the user explicitly asks for it.",
].join("\n");

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "fic-invoicing", version: pkg.version }, { instructions: INSTRUCTIONS });
  registerTools(server, ALL_TOOLS);
  return server;
}

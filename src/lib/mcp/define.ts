/** Declarative MCP tools: one `defineTool` per tool, registered on a fresh server per request. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { ApiError } from "../errors";
import { noticeText } from "../notice-text";

/**
 * - `read`: no side effects (`readOnlyHint`).
 * - `write`: changes data, free to run.
 * - `confirm`: the client must ask the user first (`destructiveHint` + `anthropic/requiresUserInteraction`).
 */
export type ToolKind = "read" | "write" | "confirm";

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  kind: ToolKind;
  run: (args: Record<string, unknown>) => Promise<unknown>;
}

export function defineTool<S extends z.ZodRawShape>(spec: {
  name: string;
  title: string;
  description: string;
  input: S;
  kind: ToolKind;
  run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}): ToolDef {
  // The SDK validates the arguments against `input` before `run` is called.
  return spec as unknown as ToolDef;
}

function annotationsOf(tool: ToolDef): ToolAnnotations {
  const base: ToolAnnotations = { title: tool.title, openWorldHint: false };
  switch (tool.kind) {
    case "read":
      return { ...base, readOnlyHint: true };
    case "write":
      return { ...base, readOnlyHint: false };
    case "confirm":
      return { ...base, readOnlyHint: false, destructiveHint: true };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export async function runTool(tool: ToolDef, args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    const result = await tool.run(args);
    // structuredContent must be a JSON object: anything else is wrapped.
    const structured = isPlainObject(result) ? result : { result: result ?? null };
    return { content: [{ type: "text", text: JSON.stringify(result ?? null, null, 2) }], structuredContent: structured };
  } catch (error) {
    if (error instanceof ApiError) return errorResult(noticeText(error.message));
    // Never log the message: Prisma errors can include query arguments (customer data).
    const code = (error as { code?: unknown } | null)?.code;
    console.error(
      `[fic-invoicing] MCP tool ${tool.name} failed:`,
      error instanceof Error ? error.name : "unknown error",
      typeof code === "string" || typeof code === "number" ? `code ${code}` : "",
    );
    return errorResult("Internal error");
  }
}

export function registerTools(server: McpServer, tools: ToolDef[]): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: annotationsOf(tool),
        ...(tool.kind === "confirm" ? { _meta: { "anthropic/requiresUserInteraction": true } } : {}),
      },
      (args: Record<string, unknown>) => runTool(tool, args),
    );
  }
}

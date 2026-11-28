import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const actions = await import("@/app/admin/actions");
const securityActions = await import("@/app/admin/security-actions");
const { PARITY } = await import("@/lib/mcp/parity");
const { ALL_TOOLS } = await import("@/lib/mcp/server");

const exported = (mod: Record<string, unknown>) => Object.keys(mod).filter((k) => typeof mod[k] === "function");

describe("panel and MCP parity", () => {
  const names = [...exported(actions), ...exported(securityActions)];

  it("classifies every panel action, and nothing else", () => {
    expect(Object.keys(PARITY).sort()).toEqual([...names].sort());
  });

  it("maps to tools that exist", () => {
    const registered = new Set(ALL_TOOLS.map((t) => t.name));
    for (const [action, entry] of Object.entries(PARITY)) {
      if ("tool" in entry) expect(registered.has(entry.tool), `${action} -> ${entry.tool}`).toBe(true);
      else expect(entry.panelOnly.length, action).toBeGreaterThan(0);
    }
  });
});

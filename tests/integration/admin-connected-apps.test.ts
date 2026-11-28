import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/admin-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/admin-session")>()),
  requireAdmin: async () => undefined,
}));

const { revokeGrantAction, revokeAllGrantsAction } = await import("@/app/admin/security-actions");
const { listPasskeySummaries } = await import("@/lib/admin-security");
const { listGrants } = await import("@/lib/oauth/grants");
const { prisma } = await import("@/lib/prisma");
const { hasTestDb, resetDb } = await import("../helpers/db");

async function redirectOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return /^REDIRECT (.+)$/.exec(error instanceof Error ? error.message : "")?.[1] ?? null;
  }
}

async function grant(clientName: string) {
  return prisma.oAuthGrant.create({
    data: {
      clientId: `dcr_${clientName}`,
      clientName,
      sessionVersion: 1,
      passwordMac: (await import("@/lib/oauth/config")).passwordMac(),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
}

describe.skipIf(!hasTestDb)("connected apps actions", () => {
  beforeEach(resetDb);
  afterAll(() => prisma.$disconnect());

  it("revokes only the chosen grant", async () => {
    const a = await grant("A");
    await grant("B");
    const data = new FormData();
    data.set("grantId", a.id);
    expect(await redirectOf(revokeGrantAction(data))).toBe("/admin/security?notice=app_revoked");
    expect((await listGrants()).map((g) => g.clientName)).toEqual(["B"]);
  });

  it("revokes every grant", async () => {
    await grant("A");
    await grant("B");
    expect(await redirectOf(revokeAllGrantsAction())).toBe("/admin/security?notice=apps_revoked");
    expect(await listGrants()).toEqual([]);
  });

  it("lists passkeys with name and dates only", async () => {
    await prisma.adminPasskey.create({
      data: { credentialId: "cred", publicKey: Buffer.from("k"), counter: 0, name: "Laptop" } as never,
    });
    const list = await listPasskeySummaries();
    expect(list).toHaveLength(1);
    expect(Object.keys(list[0]).sort()).toEqual(["createdAt", "lastUsedAt", "name"]);
  });
});

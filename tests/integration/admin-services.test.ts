import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/errors";
import { createProject as createProjectService, getProjectDetail, rotateApiKey, updateProject } from "@/lib/admin/projects";
import { removeFicAccount } from "@/lib/admin/fic-accounts";
import { updateCompany, getCompanyDetail } from "@/lib/admin/companies";
import { hashApiKey } from "@/lib/api-key";
import { prisma } from "@/lib/prisma";
import { createProject, hasTestDb, resetDb } from "../helpers/db";
import { installFicMock } from "../helpers/fic-mock";

vi.mock("@/lib/admin-session", () => ({ isAdmin: async () => true, requireAdmin: async () => undefined }));

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected a rejection");
}

describe.skipIf(!hasTestDb)("admin services (integration)", () => {
  beforeEach(async () => {
    await resetDb();
    installFicMock();
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  it("creates a project in dry run with a fici_ key, and refuses a duplicate slug", async () => {
    const { project, apiKey } = await createProjectService({ name: "My app" });
    expect(apiKey.startsWith("fici_")).toBe(true);
    expect(project.dryRun).toBe(true);
    expect(project.slug).toBe("my-app");
    const error = await rejection(createProjectService({ name: "Other", slug: "my-app" }));
    expect(error.code).toBe("conflict");
    expect(error.message).toBe('Slug "my-app" is already in use.');
  });

  it("updates only the overrides that are given", async () => {
    const { project } = await createProject({
      overrides: { vatTypeId: 5, fiscalStatements: { IT_PRIVATE: "Custom statement" } },
    });
    const detail = await updateProject(project.id, { overrides: { numeration: "/B" } });
    expect(detail.config.invoice.numeration).toBe("/B");
    expect(detail.custom).toContain("numeration");
    expect(detail.config.invoice.vatTypeId).toBe(5);
    expect(detail.custom).toContain("vatTypeId");
    expect(detail.fiscalStatements).toEqual({ IT_PRIVATE: "Custom statement" });
    expect(detail.name).toBe(project.name);
    expect(detail.active).toBe(true);
  });

  it("returns an override to inheritance with null", async () => {
    const { project } = await createProject({ overrides: { vatTypeId: 5 } });
    const detail = await updateProject(project.id, { overrides: { vatTypeId: null } });
    expect(detail.custom).not.toContain("vatTypeId");
    expect(detail.config.invoice.vatTypeId).toBe(10);
  });

  it("validates a project update", async () => {
    const { project } = await createProject();
    expect((await rejection(updateProject(project.id, { name: "" }))).code).toBe("validation_error");
    expect((await rejection(getProjectDetail("missing"))).code).toBe("not_found");
  });

  it("updates a company partially", async () => {
    const { project } = await createProject({ fiscalRegime: "ORDINARIO", sendToSdi: true });
    const detail = await updateCompany(project.companyId!, { numeration: "/A" });
    expect(detail.settings.numeration).toBe("/A");
    expect(detail.settings.fiscalRegime).toBe("ORDINARIO");
    expect(detail.settings.sendToSdi).toBe(true);
    expect((await getCompanyDetail(project.companyId!)).projects).toHaveLength(1);
  });

  it("refuses to remove an account that a project uses", async () => {
    const { project } = await createProject();
    const error = await rejection(removeFicAccount(project.company!.accountId));
    expect(error.code).toBe("conflict");
    expect(error.message).toBe("account_in_use");
  });

  it("rotates the API key", async () => {
    const { project, apiKey } = await createProject();
    const rotated = await rotateApiKey(project.id);
    expect(rotated.apiKey).not.toBe(apiKey);
    const stored = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
    expect(stored.apiKeyHash).toBe(hashApiKey(rotated.apiKey));
    expect(stored.apiKeyHash).not.toBe(hashApiKey(apiKey));
  });

  it("refuses statements over 2000 characters instead of truncating them", async () => {
    const { project } = await createProject();
    const long = "x".repeat(2001);
    const error = await rejection(updateProject(project.id, { fiscalStatements: { IT_PRIVATE: long } }));
    expect(error.code).toBe("validation_error");
    expect((await rejection(updateCompany(project.companyId!, { fiscalStatements: { IT_PRIVATE: long } }))).code).toBe("validation_error");
  });

  it("refuses unknown keys in service input", async () => {
    const { project } = await createProject();
    const error = await rejection(updateProject(project.id, { nope: 1 } as never));
    expect(error.code).toBe("validation_error");
    expect((await rejection(updateProject(project.id, { overrides: { nope: 1 } } as never))).code).toBe("validation_error");
    expect((await rejection(updateCompany(project.companyId!, { nope: 1 } as never))).code).toBe("validation_error");
  });
});

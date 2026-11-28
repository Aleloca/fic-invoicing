import { Prisma } from "@prisma/client";
import { generateApiKey } from "../api-key";
import { ApiError } from "../errors";
import { listUserCompanies } from "../fic/client";
import { getFicAccess } from "../fic/tokens";
import { prisma } from "../prisma";
import { ensureCompany } from "../projects/accounts";
import {
  connectionState,
  missingConfiguration,
  PROJECT_INCLUDE,
  resolveConfig,
  type ConnectionState,
  type OverridableKey,
  type ProjectWithCompany,
  type ResolvedConfig,
} from "../projects/config";
import { slugify } from "../slug";
import { parseOrThrow, projectUpdateSchema, statementsToDb, type ProjectUpdate } from "./schemas";
import { wrapUpstream } from "./upstream";

export interface ProjectSummary {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  dryRun: boolean;
  apiKeyPrefix: string;
  companyId: string | null;
  companyName: string | null;
  connectionState: ConnectionState;
  missing: string[];
}

export type ProjectDetail = ProjectSummary & {
  config: ResolvedConfig;
  custom: OverridableKey[];
  fiscalStatements: unknown;
  createdAt: string;
};

const unknownProject = () => new ApiError(404, "not_found", "Unknown project.");

function toDetail(project: ProjectWithCompany): ProjectDetail {
  const config = resolveConfig(project.company, project);
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    active: project.active,
    dryRun: project.dryRun,
    apiKeyPrefix: project.apiKeyPrefix,
    companyId: project.companyId,
    companyName: project.company?.name ?? null,
    connectionState: connectionState(project),
    missing: missingConfiguration(config.invoice),
    config,
    custom: [...config.overridden],
    fiscalStatements: project.fiscalStatements,
    createdAt: project.createdAt.toISOString(),
  };
}

function toSummary(project: ProjectWithCompany): ProjectSummary {
  const d = toDetail(project);
  return {
    id: d.id,
    name: d.name,
    slug: d.slug,
    active: d.active,
    dryRun: d.dryRun,
    apiKeyPrefix: d.apiKeyPrefix,
    companyId: d.companyId,
    companyName: d.companyName,
    connectionState: d.connectionState,
    missing: d.missing,
  };
}

async function loadProject(id: string): Promise<ProjectWithCompany> {
  const project = await prisma.project.findUnique({ where: { id }, include: PROJECT_INCLUDE });
  if (!project) throw unknownProject();
  return project;
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const projects = await prisma.project.findMany({ include: PROJECT_INCLUDE, orderBy: { createdAt: "desc" } });
  return projects.map(toSummary);
}

export async function getProjectDetail(id: string): Promise<ProjectDetail> {
  return toDetail(await loadProject(id));
}

export async function createProject(input: {
  name: string;
  slug?: string;
  companyId?: string | null;
}): Promise<{ project: ProjectSummary; apiKey: string }> {
  const name = input.name.trim();
  const slug = slugify(input.slug || name);
  if (!name || name.length > 100) throw new ApiError(422, "validation_error", "Name is required (max 100 characters).");
  if (!slug) throw new ApiError(422, "validation_error", "Slug must contain letters or digits.");
  const companyId = input.companyId || null;
  if (companyId && !(await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } }))) {
    throw new ApiError(422, "validation_error", "Unknown company.");
  }

  const key = generateApiKey();
  try {
    const project = await prisma.project.create({
      data: { name, slug, apiKeyHash: key.hash, apiKeyPrefix: key.displayPrefix, companyId },
      include: PROJECT_INCLUDE,
    });
    return { project: toSummary(project), apiKey: key.plaintext };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError(409, "conflict", `Slug "${slug}" is already in use.`);
    }
    throw error;
  }
}

/** Partial: only the keys present in `input` (and in `input.overrides`) change. */
export async function updateProject(id: string, input: ProjectUpdate): Promise<ProjectDetail> {
  const data = parseOrThrow(projectUpdateSchema, input, "overrides.");
  await loadProject(id);
  await prisma.project.update({
    where: { id },
    data: {
      name: data.name,
      active: data.active,
      ...data.overrides,
      ...(data.fiscalStatements !== undefined
        ? { fiscalStatements: statementsToDb(data.fiscalStatements) }
        : {}),
    },
  });
  return getProjectDetail(id);
}

export async function setProjectDryRun(id: string, dryRun: boolean): Promise<ProjectDetail> {
  await loadProject(id);
  await prisma.project.update({ where: { id }, data: { dryRun } });
  return getProjectDetail(id);
}

export async function rotateApiKey(id: string): Promise<{ project: ProjectSummary; apiKey: string }> {
  await loadProject(id);
  const key = generateApiKey();
  const project = await prisma.project.update({
    where: { id },
    data: { apiKeyHash: key.hash, apiKeyPrefix: key.displayPrefix },
    include: PROJECT_INCLUDE,
  });
  return { project: toSummary(project), apiKey: key.plaintext };
}

/** Points a project at a company, creating the company row on first use of a FIC company. */
export async function selectProjectCompany(
  id: string,
  ref: { companyId: string } | { accountId: string; ficCompanyId: number },
): Promise<ProjectDetail> {
  await loadProject(id);
  let companyId: string;
  if ("companyId" in ref) {
    if (!(await prisma.company.findUnique({ where: { id: ref.companyId }, select: { id: true } }))) {
      throw new ApiError(404, "not_found", "unknown_company");
    }
    companyId = ref.companyId;
  } else {
    const token = await getFicAccess(ref.accountId);
    const ficCompany = (await wrapUpstream(() => listUserCompanies(token))).find((c) => c.id === ref.ficCompanyId);
    if (!ficCompany) throw new ApiError(404, "not_found", "unknown_company");
    companyId = (await ensureCompany(ref.accountId, ficCompany)).id;
  }
  await prisma.project.update({ where: { id }, data: { companyId } });
  return getProjectDetail(id);
}

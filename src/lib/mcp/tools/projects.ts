import { z } from "zod";
import { sendTestInvoice } from "../../admin/invoices";
import {
  createProject,
  getProjectDetail,
  listProjects,
  rotateApiKey,
  selectProjectCompany,
  setProjectDryRun,
  updateProject,
} from "../../admin/projects";
import { projectUpdateSchema } from "../../admin/schemas";
import { ApiError } from "../../errors";
import { CUSTOMER_CATEGORIES } from "../../fiscal/types";
import { defineTool, type ToolDef } from "../define";

const projectId = z.string().min(1).describe("Project id");
const KEY_NOTE = "Shown once. Store it in the app's environment now.";

export const tools: ToolDef[] = [
  defineTool({
    name: "list_projects",
    title: "List projects",
    description: "Every project with its company, readiness, dry run state and API key prefix (never the key).",
    input: {},
    kind: "read",
    run: async () => ({ projects: await listProjects() }),
  }),
  defineTool({
    name: "get_project",
    title: "Get project",
    description:
      "A project with its resolved configuration: which values are inherited from the company and which are " +
      "custom, readiness and API key prefix (never the key).",
    input: { projectId },
    kind: "read",
    run: ({ projectId }) => getProjectDetail(projectId),
  }),
  defineTool({
    name: "create_project",
    title: "Create project",
    description:
      "Creates a project (in dry run) and returns its API key in plaintext. The key is shown only this once: " +
      "it cannot be read again, only rotated.",
    input: {
      name: z.string().describe("Project name (max 100 characters)"),
      slug: z.string().optional().describe("URL-safe identifier; derived from the name when omitted"),
      companyId: z.string().optional().describe("Id of an existing company to invoice from"),
    },
    kind: "write",
    run: async (args) => ({ ...(await createProject(args)), note: KEY_NOTE }),
  }),
  defineTool({
    name: "update_project",
    title: "Update project",
    description:
      "Changes the name, active flag, setting overrides or statements per customer category of a project. " +
      "Only the given keys change; an override set to null inherits the company value. " +
      "Dry run is not changed here: use set_project_dry_run or set_project_live. " +
      "Unknown fields are ignored; use set_project_live / set_project_dry_run to change dry run.",
    input: { projectId, ...projectUpdateSchema.shape },
    kind: "write",
    run: ({ projectId, ...update }) => updateProject(projectId, update),
  }),
  defineTool({
    name: "set_project_dry_run",
    title: "Put project in dry run",
    description: "Turns dry run on: invoices are validated by Fatture in Cloud but not created.",
    input: { projectId },
    kind: "write",
    run: ({ projectId }) => setProjectDryRun(projectId, true),
  }),
  defineTool({
    name: "set_project_live",
    title: "Put project live",
    description:
      "Turns dry run off: from now on the project's invoices are really created in Fatture in Cloud (and sent " +
      "to SDI when configured). Only on the user's explicit request.",
    input: { projectId },
    kind: "confirm",
    run: ({ projectId }) => setProjectDryRun(projectId, false),
  }),
  defineTool({
    name: "rotate_api_key",
    title: "Rotate API key",
    description:
      "Replaces the project's API key: the old one stops working immediately. Returns the new key in plaintext, once.",
    input: { projectId },
    kind: "confirm",
    run: async ({ projectId }) => ({ ...(await rotateApiKey(projectId)), note: KEY_NOTE }),
  }),
  defineTool({
    name: "select_project_company",
    title: "Select project company",
    description:
      "Points a project at a company: either companyId of a known company, or accountId plus ficCompanyId of a " +
      "Fatture in Cloud company (created on first use).",
    input: {
      projectId,
      companyId: z.string().min(1).optional().describe("Id of a known company"),
      accountId: z.string().min(1).optional().describe("Fatture in Cloud account id (with ficCompanyId)"),
      ficCompanyId: z.number().int().positive().optional().describe("Fatture in Cloud company id (with accountId)"),
    },
    kind: "write",
    run: ({ projectId, companyId, accountId, ficCompanyId }) => {
      const pairGiven = accountId !== undefined || ficCompanyId !== undefined;
      if (companyId !== undefined && !pairGiven) return selectProjectCompany(projectId, { companyId });
      if (companyId === undefined && accountId !== undefined && ficCompanyId !== undefined) {
        return selectProjectCompany(projectId, { accountId, ficCompanyId });
      }
      throw new ApiError(422, "validation_error", "Give either companyId, or accountId and ficCompanyId.");
    },
  }),
  defineTool({
    name: "test_invoice",
    title: "Send test invoice",
    description:
      "Sends a sample invoice for a project, always in dry run (validated by Fatture in Cloud, nothing created), " +
      "even on a live project. Needs a connected company. Sample customer data is filled in for the category; " +
      "fields given in customer override it.",
    input: {
      projectId,
      category: z.enum(CUSTOMER_CATEGORIES).describe("Customer category"),
      amountCents: z.number().int().positive().optional().describe("Gross amount in cents (default 1000)"),
      description: z.string().optional().describe('Item description (default "Test invoice")'),
      customer: z.record(z.string(), z.unknown()).optional().describe("Customer fields overriding the sample ones"),
    },
    kind: "write",
    run: ({ projectId, ...input }) => sendTestInvoice(projectId, input),
  }),
];

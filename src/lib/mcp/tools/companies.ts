import { z } from "zod";
import { getCompanyDetail, getFicOptions, removeCompany, updateCompany } from "../../admin/companies";
import { companySettingsSchema } from "../../admin/schemas";
import { defineTool, type ToolDef } from "../define";

const companyId = z.string().min(1).describe("Company id (from list_fic_accounts or get_project)");

export const tools: ToolDef[] = [
  defineTool({
    name: "get_company",
    title: "Get company",
    description:
      "A company with its invoicing settings (fiscal regime, VAT types, payment, numeration, stamp duty, SDI, statements) and its projects.",
    input: { companyId },
    kind: "read",
    run: ({ companyId }) => getCompanyDetail(companyId),
  }),
  defineTool({
    name: "update_company",
    title: "Update company",
    description:
      "Changes only the settings passed; the others stay as they are. Fiscal settings (regime, VAT types, stamp duty, " +
      "statements, payment methods) must be chosen by the user: use get_fic_options to show the real options and ask. " +
      "Ids are fiscal-ID numbers from get_fic_options. Unknown fields are ignored.",
    input: { companyId, ...companySettingsSchema.partial().shape },
    kind: "write",
    run: ({ companyId, ...settings }) => updateCompany(companyId, settings),
  }),
  defineTool({
    name: "remove_company",
    title: "Remove company",
    description: "Deletes a company that no project or Apple account uses and no invoice was issued from. Refused otherwise.",
    input: { companyId },
    kind: "confirm",
    run: async ({ companyId }) => {
      await removeCompany(companyId);
      return { ok: true };
    },
  }),
  defineTool({
    name: "get_fic_options",
    title: "Get Fatture in Cloud options",
    description:
      "The VAT types, payment accounts and payment methods of the company in Fatture in Cloud, with their ids. " +
      "Show them to the user: these ids are what update_company and project overrides take.",
    input: { companyId },
    kind: "read",
    run: ({ companyId }) => getFicOptions(companyId),
  }),
];

import { z } from "zod";
import {
  appleAccountInputSchema,
  appleKeyUploadLink,
  assignAppleProducts,
  checkAppleAccount,
  discoverAppleProducts,
  getAppleAccountDetail,
  issueAppleInvoice,
  listAppleAccounts,
  removeAppleAccount,
  saveAppleAccount,
  setAppleAccountDryRun,
  setAppleReportDismissed,
} from "../../admin/apple";
import { defineTool, type ToolDef } from "../define";

const appleAccountId = z.string().min(1).describe("Apple account id (from list_apple_accounts)");
const reportId = z.string().min(1).describe("App Store report id (from get_apple_account reports)");

// Going live is only possible through set_apple_account_live, which asks the user first.
const saveInput = {
  appleAccountId: z.string().min(1).optional().describe("Account to update; omit to create a new one"),
  ...appleAccountInputSchema.omit({ dryRun: true }).shape,
};

export const tools: ToolDef[] = [
  defineTool({
    name: "list_apple_accounts",
    title: "List Apple accounts",
    description: "Every Apple (App Store Connect) account with its company, dry run state, next period, last error and reports ready to invoice.",
    input: {},
    kind: "read",
    run: async () => ({ accounts: await listAppleAccounts() }),
  }),
  defineTool({
    name: "get_apple_account",
    title: "Get Apple account",
    description:
      "One Apple account with its settings (never the private key), apps, products and reports. READY reports list their " +
      "groups (keys to use with issue_apple_invoice) and how many lines still have no project.",
    input: { appleAccountId },
    kind: "read",
    run: ({ appleAccountId }) => getAppleAccountDetail(appleAccountId),
  }),
  defineTool({
    name: "get_apple_key_upload_link",
    title: "Get Apple key upload link",
    description:
      "Returns the panel link where the admin uploads the .p8 private key, so the key never travels through chat. " +
      "Omit appleAccountId for a new account.",
    input: { appleAccountId: z.string().min(1).optional().describe("Existing account whose key is replaced; omit for a new account") },
    kind: "read",
    run: async ({ appleAccountId }) => ({ url: appleKeyUploadLink(appleAccountId ?? null) }),
  }),
  defineTool({
    name: "save_apple_account",
    title: "Save Apple account",
    description:
      "Creates an Apple account (new accounts start in dry run) or updates the one given by appleAccountId. On update " +
      "every setting is replaced: omitted settings reset to empty/null, so call get_apple_account first and send the full set. " +
      "The private key (.p8 contents) is required for a new account; prefer get_apple_key_upload_link for it unless the user " +
      "explicitly wants to pass it here. Changed credentials are tested against Apple. Cannot go live: use set_apple_account_live.",
    input: saveInput,
    kind: "write",
    run: ({ appleAccountId, ...settings }) => saveAppleAccount(appleAccountId ?? null, settings),
  }),
  defineTool({
    name: "set_apple_account_dry_run",
    title: "Set Apple account to dry run",
    description: "Back to dry run: invoices are validated by Fatture in Cloud but nothing is created.",
    input: { appleAccountId },
    kind: "write",
    run: ({ appleAccountId }) => setAppleAccountDryRun(appleAccountId, true),
  }),
  defineTool({
    name: "set_apple_account_live",
    title: "Set Apple account live",
    description: "Makes the account issue real invoices to Apple. Only when the user explicitly asks for it.",
    input: { appleAccountId },
    kind: "confirm",
    run: ({ appleAccountId }) => setAppleAccountDryRun(appleAccountId, false),
  }),
  defineTool({
    name: "check_apple_account",
    title: "Check Apple for new reports",
    description: "Asks App Store Connect for new sales reports; returns the periods found.",
    input: { appleAccountId },
    kind: "write",
    run: ({ appleAccountId }) => checkAppleAccount(appleAccountId),
  }),
  defineTool({
    name: "discover_apple_products",
    title: "Discover Apple apps and products",
    description: "Reads the last two years of reports to find the account's apps and products. Then assign them with assign_apple_products.",
    input: { appleAccountId },
    kind: "write",
    run: async ({ appleAccountId }) => {
      await discoverAppleProducts(appleAccountId);
      return { ok: true };
    },
  }),
  defineTool({
    name: "assign_apple_products",
    title: "Assign Apple apps and products to projects",
    description:
      "Assigns apps (and products without an app) to projects (projectId null: unassigned) and sets the invoice line " +
      "text of apps. Only the listed rows and fields change. Ids come from get_apple_account.",
    input: {
      appleAccountId,
      apps: z
        .array(
          z.object({
            appId: z.string().min(1).describe("App id"),
            projectId: z.string().nullable().optional().describe("Project it invoices under; null to unassign"),
            invoiceItemName: z.string().nullable().optional().describe("Invoice line name; empty/null for the account default"),
            invoiceDescription: z.string().nullable().optional().describe("Invoice line description"),
          }),
        )
        .optional(),
      products: z
        .array(z.object({ productId: z.string().min(1).describe("Product id"), projectId: z.string().nullable().describe("Project, or null") }))
        .optional(),
    },
    kind: "write",
    run: async ({ appleAccountId, ...assignment }) => {
      await assignAppleProducts(appleAccountId, assignment);
      return { ok: true };
    },
  }),
  defineTool({
    name: "issue_apple_invoice",
    title: "Issue invoice to Apple",
    description:
      "Issues the invoice to Apple for a READY report (really, if the account is live). amounts are integer cents per group " +
      "key from the report groups of get_apple_account; ask the user for the amounts Apple paid. date is YYYY-MM-DD.",
    input: {
      appleAccountId,
      reportId,
      amounts: z.record(z.string(), z.number()).describe("Euro cents (integer) per group key, e.g. {\"app:abc\": 12345}"),
      date: z.string().describe("Invoice date, YYYY-MM-DD"),
      transactionId: z.string().nullable().optional().describe("Apple payment transaction id, optional"),
    },
    kind: "confirm",
    run: ({ appleAccountId, reportId, ...input }) => issueAppleInvoice(appleAccountId, reportId, input),
  }),
  defineTool({
    name: "set_apple_report_dismissed",
    title: "Dismiss or restore Apple report",
    description: "Marks a report as invoiced by hand (dismissed true), or ready again (false). Reports with an invoice are untouched.",
    input: { appleAccountId, reportId, dismissed: z.boolean().describe("true to dismiss, false to restore") },
    kind: "write",
    run: async ({ appleAccountId, reportId, dismissed }) => {
      await setAppleReportDismissed(appleAccountId, reportId, dismissed);
      return { ok: true };
    },
  }),
  defineTool({
    name: "remove_apple_account",
    title: "Remove Apple account",
    description: "Deletes an Apple account with its reports and products. Refused when it has invoices.",
    input: { appleAccountId },
    kind: "confirm",
    run: async ({ appleAccountId }) => {
      await removeAppleAccount(appleAccountId);
      return { ok: true };
    },
  }),
];

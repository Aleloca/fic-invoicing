import { z } from "zod";
import {
  disconnectFicAccount,
  ficConnectUrl,
  listAvailableCompanies,
  listFicAccounts,
  removeFicAccount,
  renameFicAccount,
} from "../../admin/fic-accounts";
import { defineTool, type ToolDef } from "../define";

const accountId = z.string().min(1).describe("Fatture in Cloud account id (from list_fic_accounts)");

export const tools: ToolDef[] = [
  defineTool({
    name: "list_fic_accounts",
    title: "List Fatture in Cloud accounts",
    description:
      "Every Fatture in Cloud account (OAuth connection) with its status (connected, disconnected or " +
      "reconnect_required), last error and the companies it holds with their project counts. Never returns tokens.",
    input: {},
    kind: "read",
    run: async () => ({ accounts: await listFicAccounts() }),
  }),
  defineTool({
    name: "list_fic_companies",
    title: "List companies of an account",
    description:
      "The companies the account's Fatture in Cloud user can access, and which of them already exist here " +
      "(companyId is null for the ones not yet used). Needs a connected account.",
    input: { accountId },
    kind: "read",
    run: async ({ accountId }) => ({ companies: await listAvailableCompanies(accountId) }),
  }),
  defineTool({
    name: "start_fic_connection",
    title: "Start Fatture in Cloud connection",
    description:
      "Returns a Fatture in Cloud authorization link to connect a new account, or to reconnect the given " +
      "accountId, optionally returning to a project. The link must be opened in a browser where the admin is " +
      "signed in to the panel.",
    input: {
      projectId: z.string().min(1).optional().describe("Project to return to after authorizing"),
      accountId: z.string().min(1).optional().describe("Existing account to reconnect; omit to connect a new one"),
    },
    kind: "write",
    run: async (args) => ({
      url: await ficConnectUrl(args),
      instructions: "Open this link in a browser where you are signed in to the panel, authorize, then tell me when you are done.",
    }),
  }),
  defineTool({
    name: "rename_fic_account",
    title: "Rename Fatture in Cloud account",
    description: "Changes the label of an account (max 100 characters).",
    input: { accountId, label: z.string().describe("New label") },
    kind: "write",
    run: async ({ accountId, label }) => {
      await renameFicAccount(accountId, label);
      return { ok: true };
    },
  }),
  defineTool({
    name: "disconnect_fic_account",
    title: "Disconnect Fatture in Cloud account",
    description:
      "Deletes the stored tokens of an account: invoicing through its companies stops until it is reconnected " +
      "with start_fic_connection. Companies and projects are kept.",
    input: { accountId },
    kind: "confirm",
    run: async ({ accountId }) => {
      await disconnectFicAccount(accountId);
      return { ok: true };
    },
  }),
  defineTool({
    name: "remove_fic_account",
    title: "Remove Fatture in Cloud account",
    description:
      "Deletes an account and its companies. Refused while a project or Apple account uses one of them or an " +
      "invoice was issued from them.",
    input: { accountId },
    kind: "confirm",
    run: async ({ accountId }) => {
      await removeFicAccount(accountId);
      return { ok: true };
    },
  }),
];

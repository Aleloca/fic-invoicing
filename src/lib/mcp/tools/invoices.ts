import { z } from "zod";
import { confirmNotInFicById, deleteInvoiceById, getInvoice, listInvoices, retryInvoiceById } from "../../admin/invoices";
import { defineTool, type ToolDef } from "../define";

const invoiceId = z.string().min(1).describe("Invoice id (from list_invoices); project and Apple invoices alike");

export const tools: ToolDef[] = [
  defineTool({
    name: "list_invoices",
    title: "List invoices",
    description:
      "Invoices newest first, 50 per page, with per-status counts and live totals. Deleted ones show only with " +
      "status DELETED. Dates are YYYY-MM-DD in Europe/Rome time, inclusive.",
    input: {
      projectId: z.string().optional().describe("Only invoices of this project"),
      appleAccountId: z.string().optional().describe("Only invoices of this Apple account"),
      status: z.enum(["ISSUED", "PENDING", "FAILED", "DELETED"]).optional().describe("Only this status"),
      from: z.string().optional().describe("First day, YYYY-MM-DD"),
      to: z.string().optional().describe("Last day, YYYY-MM-DD"),
      page: z.number().optional().describe("Page number, from 1"),
    },
    kind: "read",
    run: (filter) => listInvoices(filter),
  }),
  defineTool({
    name: "get_invoice",
    title: "Get invoice",
    description: "One invoice with its status, amounts, error if any, owner and whether it can still be deleted.",
    input: { invoiceId },
    kind: "read",
    run: ({ invoiceId }) => getInvoice(invoiceId),
  }),
  defineTool({
    name: "retry_invoice",
    title: "Retry invoice",
    description: "Tries again to create a FAILED invoice in Fatture in Cloud (really, if its owner is live).",
    input: { invoiceId },
    kind: "confirm",
    run: ({ invoiceId }) => retryInvoiceById(invoiceId),
  }),
  defineTool({
    name: "confirm_not_in_fic",
    title: "Confirm invoice not in Fatture in Cloud",
    description:
      "For an invoice in an uncertain state: confirms, after the user checked in Fatture in Cloud, that no document " +
      "exists there, so it can be retried safely.",
    input: { invoiceId },
    kind: "confirm",
    run: ({ invoiceId }) => confirmNotInFicById(invoiceId),
  }),
  defineTool({
    name: "delete_invoice",
    title: "Delete invoice",
    description:
      "Deletes the invoice, also in Fatture in Cloud when a document exists. Only works for invoices not sent to SDI.",
    input: { invoiceId },
    kind: "confirm",
    run: ({ invoiceId }) => deleteInvoiceById(invoiceId),
  }),
];

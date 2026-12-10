import type { Invoice } from "@prisma/client";

export interface InvoiceDto {
  id: string;
  idempotencyKey: string;
  externalRef: string | null;
  status: Invoice["status"];
  customerCategory: Invoice["customerCategory"];
  number: string | null;
  ficDocumentId: number | null;
  amountCents: number;
  stampDutyCents: number;
  /** Created with an amount still to be confirmed (PATCH): not sent to SDI until then. */
  provisional: boolean;
  dryRun: boolean;
  errorMessage: string | null;
  /** FAILED after an unclear outcome: Fatture in Cloud may have created it. Retry looks for it first. */
  outcomeUnknown: boolean;
  attempts: number;
  sdi: { sentAt: string | null; error: string | null };
  /** Set when status is DELETED: the document was deleted from Fatture in Cloud by an admin. */
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The columns `toInvoiceDto` reads: lists select these instead of loading the request and response blobs. */
export const INVOICE_DTO_SELECT = {
  id: true,
  idempotencyKey: true,
  externalRef: true,
  status: true,
  customerCategory: true,
  ficNumber: true,
  ficDocumentId: true,
  amountCents: true,
  stampDutyCents: true,
  provisional: true,
  dryRun: true,
  errorMessage: true,
  outcomeUnknown: true,
  attempts: true,
  sdiSentAt: true,
  sdiError: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type InvoiceDtoSource = Pick<Invoice, keyof typeof INVOICE_DTO_SELECT>;

export function toInvoiceDto(invoice: InvoiceDtoSource): InvoiceDto {
  return {
    id: invoice.id,
    idempotencyKey: invoice.idempotencyKey,
    externalRef: invoice.externalRef,
    status: invoice.status,
    customerCategory: invoice.customerCategory,
    number: invoice.ficNumber,
    ficDocumentId: invoice.ficDocumentId,
    amountCents: invoice.amountCents,
    stampDutyCents: invoice.stampDutyCents,
    provisional: invoice.provisional,
    dryRun: invoice.dryRun,
    // A row being deleted carries an internal marker, not an error.
    errorMessage: invoice.errorMessage?.startsWith("deleting:") || invoice.errorMessage === "confirming:" ? null : invoice.errorMessage,
    outcomeUnknown: invoice.outcomeUnknown,
    attempts: invoice.attempts,
    sdi: { sentAt: invoice.sdiSentAt?.toISOString() ?? null, error: invoice.sdiError },
    deletedAt: invoice.deletedAt?.toISOString() ?? null,
    createdAt: invoice.createdAt.toISOString(),
    updatedAt: invoice.updatedAt.toISOString(),
  };
}

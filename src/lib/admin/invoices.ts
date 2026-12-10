import type { Invoice, InvoiceStatus, Prisma } from "@prisma/client";
import { randomToken } from "../crypto";
import { ApiError } from "../errors";
import type { CustomerCategory } from "../fiscal/types";
import { createInvoiceSchema } from "../invoices/schema";
import { INVOICE_DTO_SELECT, toInvoiceDto, type InvoiceDto } from "../invoices/serialize";
import {
  APPLE_ACCOUNT_INCLUDE,
  confirmNotInFic,
  confirmProvisionalInvoice,
  createInvoice,
  deleteAppleInvoice,
  deleteInvoice,
  isDeletable,
  retryAppleInvoice,
  retryInvoice,
} from "../invoices/service";
import { prisma } from "../prisma";
import { PROJECT_INCLUDE } from "../projects/config";
import { z } from "zod";
import { parseOrThrow } from "./schemas";

export const PAGE_SIZE = 50;

const STATUSES: InvoiceStatus[] = ["ISSUED", "PENDING", "FAILED", "DELETED"];

export type InvoiceFilter = {
  projectId?: string;
  appleAccountId?: string;
  status?: InvoiceStatus;
  /** YYYY-MM-DD, Rome time, inclusive. */
  from?: string;
  /** YYYY-MM-DD, Rome time, inclusive. */
  to?: string;
  page?: number;
};

export type InvoiceListItem = InvoiceDto & {
  projectId: string | null;
  projectName: string | null;
  appleAccountId: string | null;
  appleAccountLabel: string | null;
  deletable: boolean;
};

export interface InvoiceList {
  invoices: InvoiceListItem[];
  /** Per status, for the filters of the list (without the status filter itself). */
  counts: Record<InvoiceStatus, number>;
  /** Real (not dry run) issued invoices of the filters. */
  live: { count: number; amountCents: number; stampDutyCents: number };
  total: number;
  page: number;
  pageCount: number;
}

/** UTC instant of 00:00 in Rome on the given yyyy-mm-dd day. */
function romeMidnight(day: string): Date {
  const utcGuess = new Date(`${day}T00:00:00Z`);
  const part = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", timeZoneName: "shortOffset" })
    .formatToParts(utcGuess)
    .find((p) => p.type === "timeZoneName")?.value;
  const match = part?.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  const offsetMinutes = match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0)) : 0;
  return new Date(utcGuess.getTime() - offsetMinutes * 60_000);
}

function nextDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export const MAX_PAGE = 10_000;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD").refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), "Not a real date");

/** Whether a value is a real YYYY-MM-DD day. */
export const isDay = (value: string): boolean => day.safeParse(value).success;

export const invoiceFilterSchema = z
  .object({
    projectId: z.string().optional().describe("Only invoices of this project (from list_projects)"),
    appleAccountId: z.string().optional().describe("Only invoices to Apple of this Apple account (from list_apple_accounts)"),
    status: z.enum(STATUSES).optional().describe("Only invoices in this status; DELETED ones show only with this filter"),
    from: day.optional().describe("First day, YYYY-MM-DD (Europe/Rome)"),
    to: day.optional().describe("Last day, YYYY-MM-DD (Europe/Rome)"),
    page: z
      .number()
      .int("Must be a positive integer")
      .min(1, "Must be a positive integer")
      .max(MAX_PAGE, `At most ${MAX_PAGE}`)
      .optional()
      .describe("Page number, 50 invoices per page, from 1"),
  })
  .strict();

export async function listInvoices(input: InvoiceFilter): Promise<InvoiceList> {
  const { projectId, appleAccountId, status, from, to, page = 1 } = parseOrThrow(invoiceFilterSchema, input);
  const scope: Prisma.InvoiceWhereInput = {
    ...(projectId ? { projectId } : {}),
    ...(appleAccountId ? { appleAccountId } : {}),
    ...(from || to
      ? { createdAt: { ...(from ? { gte: romeMidnight(from) } : {}), ...(to ? { lt: romeMidnight(nextDay(to)) } : {}) } }
      : {}),
  };
  // "All" leaves deleted invoices out: they only show under their own tab.
  const where: Prisma.InvoiceWhereInput = { ...scope, status: status ?? { not: "DELETED" } };

  const [rows, total, grouped, issued] = await Promise.all([
    prisma.invoice.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: PAGE_SIZE,
      skip: (page - 1) * PAGE_SIZE,
      select: {
        ...INVOICE_DTO_SELECT,
        project: { select: { id: true, name: true } },
        appleAccount: { select: { id: true, label: true } },
      },
    }),
    prisma.invoice.count({ where }),
    prisma.invoice.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    prisma.invoice.aggregate({
      where: { ...scope, status: "ISSUED", dryRun: false },
      _count: { _all: true },
      _sum: { amountCents: true, stampDutyCents: true },
    }),
  ]);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<InvoiceStatus, number>;
  for (const g of grouped) counts[g.status] = g._count._all;

  return {
    invoices: rows.map(({ project, appleAccount, ...invoice }) => ({
      ...toInvoiceDto(invoice),
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      appleAccountId: appleAccount?.id ?? null,
      appleAccountLabel: appleAccount?.label ?? null,
      deletable: isDeletable(invoice),
    })),
    counts,
    live: { count: issued._count._all, amountCents: issued._sum.amountCents ?? 0, stampDutyCents: issued._sum.stampDutyCents ?? 0 },
    total,
    page,
    pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  };
}

const unknownInvoice = () => new ApiError(404, "not_found", "Invoice not found");

type Owner = { projectId: string } | { appleAccountId: string };

async function loadInvoice(id: string, scope?: Owner): Promise<Invoice> {
  const invoice = await prisma.invoice.findFirst({ where: { id, ...scope } });
  if (!invoice) throw unknownInvoice();
  return invoice;
}

export async function getInvoice(
  id: string,
): Promise<InvoiceDto & { projectId: string | null; appleAccountId: string | null; deletable: boolean }> {
  const invoice = await loadInvoice(id);
  return {
    ...toInvoiceDto(invoice),
    projectId: invoice.projectId,
    appleAccountId: invoice.appleAccountId,
    deletable: isDeletable(invoice),
  };
}

/** The owner an invoice belongs to, loaded as the invoice service needs it. */
async function ownerOf(invoice: Invoice) {
  if (invoice.projectId) {
    return {
      kind: "project" as const,
      project: await prisma.project.findUniqueOrThrow({ where: { id: invoice.projectId }, include: PROJECT_INCLUDE }),
    };
  }
  if (invoice.appleAccountId) {
    return {
      kind: "apple" as const,
      account: await prisma.appleAccount.findUniqueOrThrow({ where: { id: invoice.appleAccountId }, include: APPLE_ACCOUNT_INCLUDE }),
    };
  }
  throw new ApiError(409, "conflict", "This invoice has no project or Apple account anymore.");
}

/** `scope` (the owner the caller believes the invoice has) makes a mismatch a 404. */
export async function retryInvoiceById(id: string, scope?: Owner): Promise<InvoiceDto> {
  const owner = await ownerOf(await loadInvoice(id, scope));
  return toInvoiceDto(owner.kind === "project" ? await retryInvoice(owner.project, id) : await retryAppleInvoice(owner.account, id));
}

export async function deleteInvoiceById(id: string, scope?: Owner): Promise<InvoiceDto> {
  const owner = await ownerOf(await loadInvoice(id, scope));
  return toInvoiceDto(owner.kind === "project" ? await deleteInvoice(owner.project, id) : await deleteAppleInvoice(owner.account, id));
}

export async function confirmNotInFicById(id: string, scope?: Owner): Promise<InvoiceDto> {
  const invoice = await loadInvoice(id, scope);
  await ownerOf(invoice);
  return toInvoiceDto(
    await confirmNotInFic(invoice.projectId ? { projectId: invoice.projectId } : { appleAccountId: invoice.appleAccountId! }, id),
  );
}

/** Confirms a provisional project invoice from the panel, optionally with a corrected amount. */
export async function confirmProvisionalById(id: string, scope: { projectId: string }, amountCents?: number): Promise<InvoiceDto> {
  const owner = await ownerOf(await loadInvoice(id, scope));
  if (owner.kind !== "project") throw new ApiError(409, "conflict", "Only project invoices can be provisional");
  return toInvoiceDto(await confirmProvisionalInvoice(owner.project, id, { amountCents }));
}

/** Realistic fake customers that pass the invoice validation, one per category. */
export function sampleCustomer(category: CustomerCategory): Record<string, unknown> {
  const person = { firstName: "Mario", lastName: "Rossi", email: "test@example.com" };
  switch (category) {
    case "IT_PRIVATE":
      return { category, ...person, fiscalCode: "RSSMRA85T10A562S", address: "Via Roma 1", zipCode: "00100", city: "Roma", province: "RM", countryCode: "IT" };
    case "IT_BUSINESS":
      return {
        category,
        companyName: "Test S.r.l.",
        vatNumber: "01234567897",
        sdiCode: "0000000",
        email: "test@example.com",
        address: "Via Roma 1",
        zipCode: "00100",
        city: "Roma",
        province: "RM",
        countryCode: "IT",
      };
    case "EU_PRIVATE":
      return { category, ...person, address: "Hauptstrasse 1", zipCode: "10115", city: "Berlin", countryCode: "DE" };
    case "EXTRAEU_PRIVATE":
      return { category, ...person, address: "1 Main Street", zipCode: "10001", city: "New York", countryCode: "US" };
  }
}

/**
 * Sends a test invoice of a project: always a dry run (validated by Fatture in Cloud, nothing created),
 * even on a live project.
 */
export async function sendTestInvoice(
  projectId: string,
  input: { category: CustomerCategory; amountCents?: number; description?: string; customer?: Record<string, unknown> },
): Promise<InvoiceDto> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, include: PROJECT_INCLUDE });
  if (!project) throw new ApiError(404, "not_found", "Unknown project.");
  const parsed = parseOrThrow(createInvoiceSchema, {
    idempotencyKey: `mcp-test-${randomToken(12)}`,
    customer: { ...sampleCustomer(input.category), ...input.customer, category: input.category },
    amountCents: input.amountCents ?? 1000,
    description: input.description ?? "Test invoice",
    dryRun: true,
  });
  return toInvoiceDto((await createInvoice(project, parsed)).invoice);
}

import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { productsWithProjects, syncApps } from "../appstore/apps";
import { checkAccount, discoverProducts, suggestStartPeriod } from "../appstore/check";
import { groupReport } from "../appstore/groups";
import type { ReportLine } from "../appstore/report";
import { decrypt, encrypt } from "../crypto";
import { env } from "../env";
import { ApiError } from "../errors";
import { toInvoiceDto, type InvoiceDto } from "../invoices/serialize";
import { APPLE_ACCOUNT_INCLUDE, issueAppStoreInvoice } from "../invoices/service";
import { prisma } from "../prisma";
import { eiPaymentMethod, optionalId, optionalText, parseOrThrow } from "./schemas";
import { wrapUpstream } from "./upstream";

export interface AppleAccountSummary {
  id: string;
  label: string;
  companyId: string | null;
  companyName: string | null;
  dryRun: boolean;
  nextPeriod: string;
  lastError: string | null;
  /** Reports found and not invoiced yet. */
  reportsReady: number;
}

const SUMMARY_INCLUDE = {
  company: { select: { name: true } },
  _count: { select: { reports: { where: { status: "READY" as const } } } },
} satisfies Prisma.AppleAccountInclude;

type SummaryRow = Prisma.AppleAccountGetPayload<{ include: typeof SUMMARY_INCLUDE }>;

function toSummary(account: SummaryRow): AppleAccountSummary {
  return {
    id: account.id,
    label: account.label,
    companyId: account.companyId,
    companyName: account.company?.name ?? null,
    dryRun: account.dryRun,
    nextPeriod: account.nextPeriod,
    lastError: account.lastError,
    reportsReady: account._count.reports,
  };
}

const unknownAccount = () => new ApiError(404, "not_found", "Unknown Apple account.");

async function loadSummary(id: string): Promise<AppleAccountSummary> {
  const account = await prisma.appleAccount.findUnique({ where: { id }, include: SUMMARY_INCLUDE });
  if (!account) throw unknownAccount();
  return toSummary(account);
}

async function requireAccount(id: string): Promise<void> {
  if (!(await prisma.appleAccount.findUnique({ where: { id }, select: { id: true } }))) throw unknownAccount();
}

export async function listAppleAccounts(): Promise<AppleAccountSummary[]> {
  const accounts = await prisma.appleAccount.findMany({ include: SUMMARY_INCLUDE, orderBy: { createdAt: "asc" } });
  return accounts.map(toSummary);
}

// ------------------------------------------------------------------------------------------ input

const appleCustomerSchema = z
  .object({
    name: z.string().trim().min(1, "required").max(200),
    vatNumber: z.string().trim().min(2, "required").max(30),
    address: z.string().trim().max(200).default(""),
    zipCode: z.string().trim().max(20).default(""),
    city: z.string().trim().max(100).default(""),
    province: z.string().trim().max(100).default(""),
    countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/, "two-letter country code"),
  })
  .strict();

/** The settings of an Apple account, plus its credentials; the key is only needed for a new account or a new key. */
export const appleAccountInputSchema = z
  .object({
    label: z.string().trim().min(1, "required").max(100),
    issuerId: z.string().trim().min(1, "required").max(100),
    keyId: z.string().trim().min(1, "required").max(40),
    vendorNumber: z.string().trim().regex(/^\d+$/, "digits only"),
    /** The Fatture in Cloud company that issues the invoices; empty or missing: none. */
    companyId: z.string().trim().nullable().optional(),
    itemName: z.string().trim().min(1, "required").max(191),
    vatTypeId: optionalId.optional(),
    paymentAccountId: optionalId.optional(),
    paymentMethodId: optionalId.optional(),
    eiPaymentMethod,
    statement: optionalText(2000).optional(),
    customer: appleCustomerSchema,
    /** First Apple fiscal period ("<fiscal year>-<period>") to check; default: after the latest report Apple has. */
    startPeriod: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}$/, "invalid period")
      .optional(),
    /** The .p8 file contents. */
    privateKey: z
      .string()
      .trim()
      .refine((v) => v.includes("PRIVATE KEY"), "The private key must be the .p8 file from App Store Connect.")
      .optional(),
    /** Default true for a new account; unchanged on update when omitted. */
    dryRun: z.boolean().optional(),
  })
  .strict();
export type AppleAccountInput = z.input<typeof appleAccountInputSchema>;

/** The account's apps, the products of the last two years of reports, and which app each belongs to. */
async function loadAppsAndProducts(accountId: string): Promise<void> {
  await discoverProducts(accountId);
  await syncApps(accountId);
}

/**
 * Creates (id null) or updates an Apple account; every setting is replaced by the input. New or
 * changed credentials are tested against Apple; a new account starts after the latest report Apple
 * has, unless a period is chosen.
 */
export async function saveAppleAccount(id: string | null, input: AppleAccountInput): Promise<AppleAccountSummary> {
  const d = parseOrThrow(appleAccountInputSchema, input);
  const companyId = d.companyId || null;
  if (companyId && !(await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } }))) {
    throw new ApiError(422, "validation_error", "Unknown company.");
  }

  const existing = id ? await prisma.appleAccount.findUnique({ where: { id } }) : null;
  if (id && !existing) throw unknownAccount();
  const uploaded = d.privateKey ?? "";
  if (!existing && !uploaded) throw new ApiError(422, "validation_error", "Upload the .p8 private key.");
  const privateKey = uploaded || decrypt(existing!.privateKeyEnc);
  const credentialsChanged =
    !existing ||
    Boolean(uploaded) ||
    existing.issuerId !== d.issuerId ||
    existing.keyId !== d.keyId ||
    existing.vendorNumber !== d.vendorNumber;

  let nextPeriod = d.startPeriod || existing?.nextPeriod || "";
  if (credentialsChanged) {
    try {
      const suggested = await suggestStartPeriod({ issuerId: d.issuerId, keyId: d.keyId, privateKey, vendorNumber: d.vendorNumber });
      if (!nextPeriod) nextPeriod = suggested.start;
    } catch (error) {
      throw new ApiError(
        422,
        "validation_error",
        `App Store Connect refused the key: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  const data = {
    label: d.label,
    issuerId: d.issuerId,
    keyId: d.keyId,
    vendorNumber: d.vendorNumber,
    privateKeyEnc: encrypt(privateKey),
    companyId,
    dryRun: d.dryRun ?? existing?.dryRun ?? true,
    itemName: d.itemName,
    vatTypeId: d.vatTypeId ?? null,
    paymentAccountId: d.paymentAccountId ?? null,
    paymentMethodId: d.paymentMethodId ?? null,
    eiPaymentMethod: d.eiPaymentMethod,
    statement: d.statement ?? null,
    customer: { ...d.customer, countryCode: d.customer.countryCode.toUpperCase() },
    nextPeriod,
    lastError: null,
  };
  if (existing) {
    await prisma.appleAccount.update({ where: { id: existing.id }, data });
    return loadSummary(existing.id);
  }
  const created = await prisma.appleAccount.create({ data });
  // Apps and products sold so far, so apps can be assigned to projects before the first report.
  await loadAppsAndProducts(created.id).catch((error) =>
    console.warn("[fic-invoicing] could not read past Apple reports", error instanceof Error ? error.message : error),
  );
  return loadSummary(created.id);
}

export async function setAppleAccountDryRun(id: string, dryRun: boolean): Promise<AppleAccountSummary> {
  await requireAccount(id);
  await prisma.appleAccount.update({ where: { id }, data: { dryRun } });
  return loadSummary(id);
}

// ------------------------------------------------------------------------------------------ detail

export interface AppleReportGroup {
  key: string;
  projectName: string;
  appName: string | null;
  itemName: string | null;
}

export interface AppleAccountDetail extends AppleAccountSummary {
  settings: {
    label: string;
    issuerId: string;
    keyId: string;
    vendorNumber: string;
    companyId: string | null;
    itemName: string;
    vatTypeId: number | null;
    paymentAccountId: number | null;
    paymentMethodId: number | null;
    eiPaymentMethod: string;
    statement: string | null;
    customer: Record<string, string>;
    hasPrivateKey: true;
  };
  apps: {
    id: string;
    appleId: string;
    sku: string;
    name: string;
    projectId: string | null;
    invoiceItemName: string | null;
    invoiceDescription: string | null;
  }[];
  /** `projectId` is the effective project: its app's, or its own when the app has none. */
  products: { id: string; appleId: string; sku: string; title: string; appId: string | null; projectId: string | null }[];
  reports: {
    id: string;
    period: string;
    status: string;
    invoiceId: string | null;
    /** READY reports only: what the invoice will contain, one line per app or project. */
    groups?: AppleReportGroup[];
    /** READY reports only: report lines whose product has no project yet; assign them before invoicing. */
    unassignedLines?: number;
  }[];
}

export async function getAppleAccountDetail(id: string): Promise<AppleAccountDetail> {
  const account = await prisma.appleAccount.findUnique({ where: { id }, include: SUMMARY_INCLUDE });
  if (!account) throw unknownAccount();
  const [apps, products, reports] = await Promise.all([
    prisma.appleApp.findMany({ where: { accountId: id }, orderBy: { name: "asc" } }),
    productsWithProjects(id),
    prisma.appStoreReport.findMany({ where: { accountId: id }, orderBy: { period: "desc" } }),
  ]);
  return {
    ...toSummary(account),
    settings: {
      label: account.label,
      issuerId: account.issuerId,
      keyId: account.keyId,
      vendorNumber: account.vendorNumber,
      companyId: account.companyId,
      itemName: account.itemName,
      vatTypeId: account.vatTypeId,
      paymentAccountId: account.paymentAccountId,
      paymentMethodId: account.paymentMethodId,
      eiPaymentMethod: account.eiPaymentMethod,
      statement: account.statement,
      customer: account.customer as Record<string, string>,
      hasPrivateKey: true,
    },
    apps: apps.map((a) => ({
      id: a.id,
      appleId: a.appleId,
      sku: a.sku,
      name: a.name,
      projectId: a.projectId,
      invoiceItemName: a.invoiceItemName,
      invoiceDescription: a.invoiceDescription,
    })),
    products: products.map((p) => ({ id: p.id, appleId: p.appleId, sku: p.sku, title: p.title, appId: p.appId, projectId: p.projectId })),
    reports: reports.map((r) => {
      const base = { id: r.id, period: r.period, status: r.status, invoiceId: r.invoiceId };
      if (r.status !== "READY") return base;
      const grouped = groupReport(r.lines as unknown as ReportLine[], products, undefined);
      return {
        ...base,
        groups: grouped.groups.map((g) => ({ key: g.key, projectName: g.projectName, appName: g.appName, itemName: g.itemName })),
        unassignedLines: grouped.unassigned.length,
      };
    }),
  };
}

// ------------------------------------------------------------------------------------------ actions

/** Checks Apple for new reports; the periods found. */
export async function checkAppleAccount(id: string): Promise<{ found: string[] }> {
  await requireAccount(id);
  return { found: (await wrapUpstream(() => checkAccount(id))).found };
}

export async function discoverAppleProducts(id: string): Promise<void> {
  await requireAccount(id);
  await wrapUpstream(() => loadAppsAndProducts(id));
}

const assignSchema = z
  .object({
    apps: z
      .array(
        z
          .object({
            appId: z.string().min(1),
            projectId: z.string().nullable().optional(),
            invoiceItemName: optionalText(191).optional(),
            invoiceDescription: optionalText(1000).optional(),
          })
          .strict(),
      )
      .optional(),
    products: z.array(z.object({ productId: z.string().min(1), projectId: z.string().nullable() }).strict()).optional(),
  })
  .strict();

/**
 * Assigns apps and products without an app to projects (null: unassigned) and sets the invoice line
 * of apps. Only the listed rows, and only the listed fields of them, change.
 */
export async function assignAppleProducts(id: string, input: z.input<typeof assignSchema>): Promise<void> {
  const data = parseOrThrow(assignSchema, input);
  await requireAccount(id);
  const wanted = new Set([...(data.apps ?? []).map((a) => a.projectId), ...(data.products ?? []).map((p) => p.projectId)]);
  wanted.delete(null);
  wanted.delete(undefined);
  const known = new Set((await prisma.project.findMany({ where: { id: { in: [...wanted] as string[] } }, select: { id: true } })).map((p) => p.id));
  for (const projectId of wanted) {
    if (!known.has(projectId as string)) throw new ApiError(422, "validation_error", `Unknown project ${projectId}.`);
  }

  const apps = new Map((await prisma.appleApp.findMany({ where: { accountId: id } })).map((a) => [a.id, a]));
  const products = new Map((await prisma.appleProduct.findMany({ where: { accountId: id } })).map((p) => [p.id, p]));
  // Only the rows that change, in one transaction.
  const writes: Prisma.PrismaPromise<unknown>[] = [];
  for (const row of data.apps ?? []) {
    const app = apps.get(row.appId);
    if (!app) throw new ApiError(422, "validation_error", `Unknown app ${row.appId}.`);
    const changes = {
      ...(row.projectId !== undefined && row.projectId !== app.projectId ? { projectId: row.projectId } : {}),
      ...(row.invoiceItemName !== undefined && row.invoiceItemName !== app.invoiceItemName ? { invoiceItemName: row.invoiceItemName } : {}),
      ...(row.invoiceDescription !== undefined && row.invoiceDescription !== app.invoiceDescription
        ? { invoiceDescription: row.invoiceDescription }
        : {}),
    };
    if (Object.keys(changes).length > 0) writes.push(prisma.appleApp.update({ where: { id: app.id }, data: changes }));
  }
  for (const row of data.products ?? []) {
    const product = products.get(row.productId);
    if (!product) throw new ApiError(422, "validation_error", `Unknown product ${row.productId}.`);
    if (row.projectId !== product.projectId) {
      writes.push(prisma.appleProduct.update({ where: { id: product.id }, data: { projectId: row.projectId } }));
    }
  }
  if (writes.length > 0) await prisma.$transaction(writes);
}

const issueSchema = z
  .object({
    /** Euro cents per group key ("app:<id>" or "project:<id>", see the report groups). */
    amounts: z.record(z.string(), z.number()),
    date: z.string(),
    transactionId: z.string().nullable().optional(),
  })
  .strict();

/** Issues the invoice to Apple for a READY report: one line per group, with the euro cents the admin confirmed. */
export async function issueAppleInvoice(accountId: string, reportId: string, input: z.input<typeof issueSchema>): Promise<InvoiceDto> {
  const { amounts, date, transactionId } = parseOrThrow(issueSchema, input);
  const account = await prisma.appleAccount.findUnique({ where: { id: accountId }, include: APPLE_ACCOUNT_INCLUDE });
  if (!account) throw unknownAccount();
  const report = await prisma.appStoreReport.findFirst({ where: { id: reportId, accountId } });
  if (!report) throw new ApiError(404, "not_found", "Report not found.");
  const groups = groupReport(report.lines as unknown as ReportLine[], await productsWithProjects(accountId), undefined);
  if (groups.unassigned.length > 0) {
    throw new ApiError(422, "validation_error", "Assign every product of the report to a project first.");
  }
  const keys = new Set(groups.groups.map((g) => g.key));
  for (const key of Object.keys(amounts)) {
    if (!keys.has(key)) throw new ApiError(422, "validation_error", `Unknown group "${key}": use the keys of the report groups.`);
  }

  const lines = [];
  for (const group of groups.groups) {
    const amountCents = amounts[group.key];
    if (!Number.isInteger(amountCents) || !(amountCents > 0)) {
      throw new ApiError(422, "validation_error", `amounts.${group.key}: must be a positive integer number of cents (${group.appName ?? group.projectName})`);
    }
    lines.push({
      projectId: group.projectId,
      appName: group.projectName,
      itemName: group.itemName,
      description: group.description,
      amountCents,
    });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(422, "validation_error", "Pick the invoice date.");

  const invoice = await issueAppStoreInvoice(account, reportId, {
    lines,
    date,
    transactionId: transactionId?.trim().slice(0, 60) || null,
  });
  return toInvoiceDto(invoice);
}

/** Marks a report as invoiced by hand, or (undo) ready again. */
export async function setAppleReportDismissed(accountId: string, reportId: string, dismissed: boolean): Promise<void> {
  await requireAccount(accountId);
  await prisma.appStoreReport.updateMany({
    where: { id: reportId, accountId, invoiceId: null },
    data: { status: dismissed ? "DISMISSED" : "READY" },
  });
}

/** Removes an Apple account that has no invoices; its reports and products go with it. */
export async function removeAppleAccount(id: string): Promise<void> {
  await requireAccount(id);
  if ((await prisma.invoice.count({ where: { appleAccountId: id } })) > 0) {
    throw new ApiError(409, "conflict", "This account has invoices to Apple, kept for the record: it cannot be removed.");
  }
  await prisma.appleAccount.delete({ where: { id } });
}

/** Where the admin uploads the .p8 key: the key never travels through chat. */
export function appleKeyUploadLink(accountId: string | null): string {
  return `${env.publicBaseUrl()}/admin/apple/${accountId ?? "new"}`;
}

"use server";

import { Prisma } from "@prisma/client";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { factorState } from "@/lib/admin-security";
import { createAdminSession, createPendingSession, destroyAdminSession, requireAdmin } from "@/lib/admin-session";
import { checkAccount, discoverProducts, suggestStartPeriod } from "@/lib/appstore/check";
import { decrypt, encrypt, safeEqual } from "@/lib/crypto";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/errors";
import { CUSTOMER_CATEGORIES, type CustomerCategory } from "@/lib/fiscal/types";
import { OVERRIDABLE, PROJECT_INCLUDE, type OverridableKey } from "@/lib/projects/config";
import { removeCompany, updateCompany } from "@/lib/admin/companies";
import { disconnectFicAccount, ficConnectUrl, removeFicAccount, renameFicAccount } from "@/lib/admin/fic-accounts";
import { createProject, rotateApiKey, selectProjectCompany, setProjectDryRun, updateProject } from "@/lib/admin/projects";
import type { CompanySettings, ProjectUpdate } from "@/lib/admin/schemas";
import {
  APPLE_ACCOUNT_INCLUDE,
  confirmNotInFic,
  deleteAppleInvoice,
  deleteInvoice,
  issueAppStoreInvoice,
  retryAppleInvoice,
  retryInvoice,
} from "@/lib/invoices/service";
import { productsWithProjects, syncApps } from "@/lib/appstore/apps";
import { groupReport } from "@/lib/appstore/groups";
import type { ReportLine } from "@/lib/appstore/report";
import { prisma } from "@/lib/prisma";
import { clientIp } from "@/lib/client-ip";
import { RateLimiter } from "@/lib/rate-limit";

export interface FormState {
  error?: string;
  apiKey?: string;
  projectId?: string;
}

const loginLimiter = new RateLimiter(10);

export async function loginAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const ip = await clientIp();
  if (loginLimiter.hit(`login:${ip}`) > 0) return { error: "Too many attempts, try again in a minute." };
  const password = String(formData.get("password") ?? "");
  if (!password || !safeEqual(password, env.adminPassword())) return { error: "Wrong password." };
  if ((await factorState()).enabled) {
    await createPendingSession();
    redirect("/admin/login/verify");
  }
  await createAdminSession();
  redirect("/admin");
}

export async function logoutAction(): Promise<void> {
  await destroyAdminSession();
  redirect("/admin/login");
}

/** The message of a service error, to show in the panel; anything else is a real failure. */
function serviceError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  throw error;
}

export async function createProjectAction(_prev: FormState, formData: FormData): Promise<FormState> {
  await requireAdmin();
  try {
    const { project, apiKey } = await createProject({
      name: String(formData.get("name") ?? ""),
      slug: String(formData.get("slug") ?? ""),
      companyId: String(formData.get("companyId") ?? "") || null,
    });
    revalidatePath("/admin");
    return { apiKey, projectId: project.id };
  } catch (error) {
    return { error: serviceError(error) };
  }
}

export async function rotateApiKeyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  await requireAdmin();
  const projectId = String(formData.get("projectId") ?? "");
  try {
    const { apiKey } = await rotateApiKey(projectId);
    revalidatePath(`/admin/projects/${projectId}`);
    return { apiKey, projectId };
  } catch (error) {
    return { error: serviceError(error) };
  }
}

/** Starts the FIC authorization for a new account, optionally returning to a project. */
export async function connectAccountAction(projectId: string | null): Promise<void> {
  await requireAdmin();
  redirect(await ficConnectUrl(projectId ? { projectId } : {}));
}

/** Starts the FIC authorization again for an existing account (expired or revoked tokens). */
export async function reconnectAccountAction(accountId: string, projectId: string | null): Promise<void> {
  await requireAdmin();
  let url: string;
  try {
    url = await ficConnectUrl(projectId ? { accountId, projectId } : { accountId });
  } catch (error) {
    redirect(`/admin/fic?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(url);
}

export async function disconnectAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  await disconnectFicAccount(accountId);
  redirect(`/admin/fic?notice=disconnected`);
}

export async function removeAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  try {
    await removeFicAccount(accountId);
  } catch (error) {
    redirect(`/admin/fic?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(`/admin/fic?notice=account_removed`);
}

export async function renameAccountAction(accountId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const label = String(formData.get("label") ?? "").trim().slice(0, 100);
  if (label) await renameFicAccount(accountId, label);
  redirect(`/admin/fic?notice=saved`);
}

export async function removeCompanyAction(companyId: string): Promise<void> {
  await requireAdmin();
  try {
    await removeCompany(companyId);
  } catch (error) {
    if (error instanceof ApiError && error.code === "not_found") redirect("/admin/fic");
    redirect(`/admin/companies/${companyId}?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(`/admin/fic?notice=company_removed`);
}

/** Points a project at a FIC company (`<accountId>:<ficCompanyId>`), creating the company row on first use. */
export async function selectCompanyAction(projectId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const [accountId, rawId] = String(formData.get("company") ?? "").split(":");
  const ficCompanyId = Number(rawId);
  const back = `/admin/projects/${projectId}/company`;
  if (!accountId || !Number.isInteger(ficCompanyId)) redirect(`${back}?error=unknown_company`);

  try {
    await selectProjectCompany(projectId, { accountId, ficCompanyId });
  } catch (error) {
    redirect(`${back}?error=${encodeURIComponent(error instanceof Error ? error.message : "unknown_company")}`);
  }
  redirect(`/admin/projects/${projectId}?notice=connected`);
}

const optionalId = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : Number(v)))
  .refine((v) => v === null || (Number.isInteger(v) && v > 0), "Must be a positive integer");

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v));

const eiPaymentMethod = z
  .string()
  .trim()
  .regex(/^MP\d{2}$/, "Must be an SDI payment code like MP08");

/** An id field of a form: empty is null, anything else a number (an invalid one fails the service validation). */
function idField(formData: FormData, name: string): number | null {
  const raw = String(formData.get(name) ?? "").trim();
  return raw === "" ? null : Number(raw);
}

/** Per-category statement texts from the form; empty fields are left out (inherit / preset). */
function statementsFrom(formData: FormData): Partial<Record<CustomerCategory, string>> | null {
  const statements: Partial<Record<CustomerCategory, string>> = {};
  for (const category of CUSTOMER_CATEGORIES) {
    const value = String(formData.get(`statement_${category}`) ?? "").trim();
    if (value) statements[category] = value.slice(0, 2000);
  }
  return Object.keys(statements).length > 0 ? statements : null;
}

function issuesMessage(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

export async function updateCompanyAction(companyId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const text = (name: string) => String(formData.get(name) ?? "");
  try {
    await updateCompany(companyId, {
      fiscalRegime: text("fiscalRegime") as CompanySettings["fiscalRegime"],
      vatTypeId: idField(formData, "vatTypeId"),
      nonTaxableVatTypeId: idField(formData, "nonTaxableVatTypeId"),
      paymentAccountId: idField(formData, "paymentAccountId"),
      paymentMethodId: idField(formData, "paymentMethodId"),
      numeration: text("numeration"),
      itemCode: text("itemCode"),
      eiPaymentMethod: text("eiPaymentMethod"),
      stampDutyMode: text("stampDutyMode") as CompanySettings["stampDutyMode"],
      stampDutyVatTypeId: idField(formData, "stampDutyVatTypeId"),
      sendToSdi: formData.get("sendToSdi") === "on",
      fiscalStatements: statementsFrom(formData),
    });
  } catch (error) {
    redirect(`/admin/companies/${companyId}?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(`/admin/companies/${companyId}?notice=saved`);
}

/** The value of an overridable setting from its form field. */
function overrideField(formData: FormData, key: OverridableKey): unknown {
  switch (key) {
    case "vatTypeId":
    case "nonTaxableVatTypeId":
    case "paymentAccountId":
    case "paymentMethodId":
    case "stampDutyVatTypeId":
      return idField(formData, key);
    case "sendToSdi":
      return formData.get(key) === "on";
    default:
      return String(formData.get(key) ?? "");
  }
}

export async function updateProjectAction(projectId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const back = `/admin/projects/${projectId}`;
  // Each setting is either inherited (null) or customized, when its "custom" box is ticked.
  const overrides: Record<string, unknown> = {};
  for (const key of OVERRIDABLE) {
    overrides[key] = formData.get(`custom_${key}`) === "on" ? overrideField(formData, key) : null;
  }
  try {
    await updateProject(projectId, {
      name: String(formData.get("name") ?? ""),
      active: formData.get("active") === "on",
      overrides: overrides as ProjectUpdate["overrides"],
      fiscalStatements: statementsFrom(formData),
    });
    await setProjectDryRun(projectId, formData.get("dryRun") === "on");
  } catch (error) {
    redirect(`${back}?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(`${back}?notice=saved`);
}

/** Where an invoice action returns: the page it was sent from, when it is an admin invoices list. */
function invoicesReturnPath(projectId: string | null, formData: FormData | undefined, notice: string): string {
  const raw = String(formData?.get("returnTo") ?? "");
  const base = /^\/admin\/(invoices|projects\/[\w-]+\/invoices|apple\/[\w-]+)(\?[\w=&%.:-]*)?$/.test(raw)
    ? raw
    : projectId
      ? `/admin/projects/${projectId}/invoices`
      : "/admin/invoices";
  const url = new URL(base, "http://local");
  url.searchParams.set("notice", notice);
  return `${url.pathname}${url.search}`;
}

export async function retryInvoiceAction(projectId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: PROJECT_INCLUDE });
  let notice = "retried";
  try {
    const invoice = await retryInvoice(project, invoiceId);
    if (invoice.status === "FAILED") notice = "retry_failed";
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath(projectId, formData, notice));
}

/** The admin checked Fatture in Cloud: an invoice with an unknown outcome is not there. */
export async function confirmNotInFicAction(
  owner: { projectId: string } | { appleAccountId: string },
  invoiceId: string,
  formData?: FormData,
): Promise<void> {
  await requireAdmin();
  const projectId = "projectId" in owner ? String(owner.projectId) : null;
  const scope = projectId ? { projectId } : { appleAccountId: String((owner as { appleAccountId: string }).appleAccountId) };
  let notice = "outcome_cleared";
  try {
    await confirmNotInFic(scope, invoiceId);
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath(projectId, formData, notice));
}

export async function deleteInvoiceAction(projectId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: PROJECT_INCLUDE });
  let notice = "deleted";
  try {
    await deleteInvoice(project, invoiceId);
  } catch (error) {
    if (!(error instanceof ApiError)) console.error("[fic-invoicing] unexpected error while deleting invoice", invoiceId, error);
    notice = error instanceof ApiError ? `delete_error:${error.code}:${error.message}` : "delete_error";
  }
  redirect(invoicesReturnPath(projectId, formData, notice));
}

// ------------------------------------------------------------------ Apple accounts (App Store payouts)

const applePath = (accountId: string) => `/admin/apple/${accountId}`;

function appleBack(accountId: string, key: "notice" | "error", value: string): never {
  redirect(`${applePath(accountId)}?${key}=${encodeURIComponent(value)}`);
}

const appleSchema = z.object({
  label: z.string().trim().min(1, "required").max(100),
  issuerId: z.string().trim().min(1, "required").max(100),
  keyId: z.string().trim().min(1, "required").max(40),
  vendorNumber: z.string().trim().regex(/^\d+$/, "digits only"),
  companyId: z.string().trim(),
  itemName: z.string().trim().min(1, "required").max(191),
  vatTypeId: optionalId,
  paymentAccountId: optionalId,
  paymentMethodId: optionalId,
  eiPaymentMethod,
  statement: optionalText(2000),
  customerName: z.string().trim().min(1, "required").max(200),
  customerVatNumber: z.string().trim().min(2, "required").max(30),
  customerAddress: z.string().trim().max(200),
  customerZipCode: z.string().trim().max(20),
  customerCity: z.string().trim().max(100),
  customerProvince: z.string().trim().max(100),
  customerCountryCode: z.string().trim().regex(/^[A-Za-z]{2}$/, "two-letter country code"),
  startPeriod: z
    .string()
    .trim()
    .regex(/^(\d{4}-\d{2})?$/, "invalid period"),
});

/**
 * Creates (accountId null) or updates an Apple account. New or changed credentials are tested
 * against Apple; a new account starts after the latest report Apple has, unless a period is chosen.
 */
export async function saveAppleAccountAction(accountId: string | null, formData: FormData): Promise<void> {
  await requireAdmin();
  const errorBack: (message: string) => never = (message) =>
    accountId ? appleBack(accountId, "error", message) : redirect(`/admin/apple/new?error=${encodeURIComponent(message)}`);
  const field = (name: string) => String(formData.get(name) ?? "");
  const parsed = appleSchema.safeParse(Object.fromEntries(Object.keys(appleSchema.shape).map((k) => [k, field(k)])));
  if (!parsed.success) errorBack(issuesMessage(parsed.error));
  const d = parsed.data;
  if (d.companyId && !(await prisma.company.findUnique({ where: { id: d.companyId }, select: { id: true } }))) {
    errorBack("Unknown company.");
  }

  const file = formData.get("privateKey");
  const uploaded = file instanceof File && file.size > 0 ? (await file.text()).trim() : "";
  if (uploaded && !uploaded.includes("PRIVATE KEY")) errorBack("The private key must be the .p8 file from App Store Connect.");

  const existing = accountId ? await prisma.appleAccount.findUnique({ where: { id: accountId } }) : null;
  if (accountId && !existing) redirect("/admin/apple");
  if (!existing && !uploaded) errorBack("Upload the .p8 private key.");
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
      errorBack(`App Store Connect refused the key: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  const data = {
    label: d.label,
    issuerId: d.issuerId,
    keyId: d.keyId,
    vendorNumber: d.vendorNumber,
    privateKeyEnc: encrypt(privateKey),
    companyId: d.companyId || null,
    dryRun: formData.get("dryRun") === "on",
    itemName: d.itemName,
    vatTypeId: d.vatTypeId,
    paymentAccountId: d.paymentAccountId,
    paymentMethodId: d.paymentMethodId,
    eiPaymentMethod: d.eiPaymentMethod,
    statement: d.statement,
    customer: {
      name: d.customerName,
      vatNumber: d.customerVatNumber,
      address: d.customerAddress,
      zipCode: d.customerZipCode,
      city: d.customerCity,
      province: d.customerProvince,
      countryCode: d.customerCountryCode.toUpperCase(),
    },
    nextPeriod,
    lastError: null,
  };
  if (existing) {
    await prisma.appleAccount.update({ where: { id: existing.id }, data });
    appleBack(existing.id, "notice", "apple_saved");
  }
  const created = await prisma.appleAccount.create({ data });
  // Apps and products sold so far, so apps can be assigned to projects before the first report.
  await loadAppsAndProducts(created.id).catch((error) =>
    console.warn("[fic-invoicing] could not read past Apple reports", error instanceof Error ? error.message : error),
  );
  appleBack(created.id, "notice", "apple_connected");
}

export async function checkAppleAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  let found: string[] = [];
  try {
    found = (await checkAccount(accountId)).found;
  } catch (error) {
    appleBack(accountId, "error", `Check failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  appleBack(accountId, "notice", found.length > 0 ? "apple_found" : "apple_nothing_new");
}

/** The account's apps, the products of the last two years of reports, and which app each belongs to. */
async function loadAppsAndProducts(accountId: string): Promise<void> {
  await discoverProducts(accountId);
  await syncApps(accountId);
}

export async function discoverAppleProductsAction(accountId: string): Promise<void> {
  await requireAdmin();
  try {
    await loadAppsAndProducts(accountId);
  } catch (error) {
    appleBack(accountId, "error", `Could not read apps and reports: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  appleBack(accountId, "notice", "apple_products_found");
}

/**
 * Assigns apps (`app_<id>`) and products without an app (`product_<id>`) to projects; an empty
 * value leaves it unassigned.
 */
export async function assignAppleProductsAction(accountId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const projectIds = new Set((await prisma.project.findMany({ select: { id: true } })).map((p) => p.id));
  const valueOf = (name: string): string | null | undefined => {
    const value = formData.get(name);
    if (value === null) return undefined;
    const id = String(value);
    return id && projectIds.has(id) ? id : id ? undefined : null;
  };
  const text = (name: string, max: number) => {
    const value = formData.get(name);
    return value === null ? undefined : String(value).trim().slice(0, max) || null;
  };
  // Only the rows that change, in one transaction.
  const writes: Prisma.PrismaPromise<unknown>[] = [];
  const apps = await prisma.appleApp.findMany({
    where: { accountId },
    select: { id: true, projectId: true, invoiceItemName: true, invoiceDescription: true },
  });
  for (const app of apps) {
    const projectId = valueOf(`app_${app.id}`);
    const invoiceItemName = text(`appItem_${app.id}`, 191);
    const invoiceDescription = text(`appDescription_${app.id}`, 1000);
    const data = {
      ...(projectId !== undefined && projectId !== app.projectId ? { projectId } : {}),
      ...(invoiceItemName !== undefined && invoiceItemName !== app.invoiceItemName ? { invoiceItemName } : {}),
      ...(invoiceDescription !== undefined && invoiceDescription !== app.invoiceDescription ? { invoiceDescription } : {}),
    };
    if (Object.keys(data).length > 0) writes.push(prisma.appleApp.update({ where: { id: app.id }, data }));
  }
  for (const product of await prisma.appleProduct.findMany({ where: { accountId }, select: { id: true, projectId: true } })) {
    const projectId = valueOf(`product_${product.id}`);
    if (projectId !== undefined && projectId !== product.projectId) {
      writes.push(prisma.appleProduct.update({ where: { id: product.id }, data: { projectId } }));
    }
  }
  if (writes.length > 0) await prisma.$transaction(writes);
  appleBack(accountId, "notice", "apple_products_saved");
}

/** "1,18", "1.18" or "1 234,50" euro → cents. */
function euroCents(raw: string): number | null {
  const clean = raw.trim().replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}

/** Issues the invoice to Apple for a report: one `amount_<projectId>` field per project of the report. */
export async function issueAppleInvoiceAction(accountId: string, reportId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const account = await prisma.appleAccount.findUnique({ where: { id: accountId }, include: APPLE_ACCOUNT_INCLUDE });
  if (!account) redirect("/admin/apple");
  const report = await prisma.appStoreReport.findFirst({ where: { id: reportId, accountId } });
  if (!report) appleBack(accountId, "error", "Report not found.");
  const groups = groupReport(report.lines as unknown as ReportLine[], await productsWithProjects(accountId), undefined);
  if (groups.unassigned.length > 0) appleBack(accountId, "error", "Assign every product of the report to a project first.");

  const lines = [];
  for (const group of groups.groups) {
    const amountCents = euroCents(String(formData.get(`amount_${group.key}`) ?? ""));
    if (!amountCents || amountCents <= 0) {
      appleBack(accountId, "error", `Type the amount in euro for ${group.appName ?? group.projectName}, for example 1,18.`);
    }
    lines.push({
      projectId: group.projectId,
      appName: group.projectName,
      itemName: group.itemName,
      description: group.description,
      amountCents,
    });
  }
  const date = String(formData.get("date") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) appleBack(accountId, "error", "Pick the invoice date.");
  const transactionId = String(formData.get("transactionId") ?? "").trim().slice(0, 60) || null;

  let notice = "apple_issued";
  try {
    const invoice = await issueAppStoreInvoice(account, reportId, { lines, date, transactionId });
    if (invoice.status === "FAILED") notice = "apple_failed";
  } catch (error) {
    appleBack(accountId, "error", error instanceof Error ? error.message : "Could not issue the invoice");
  }
  appleBack(accountId, "notice", notice);
}

/** Marks a report as invoiced by hand, or (undo) ready again. */
export async function setAppleReportDismissedAction(accountId: string, reportId: string, dismissed: boolean): Promise<void> {
  await requireAdmin();
  await prisma.appStoreReport.updateMany({
    where: { id: reportId, accountId, invoiceId: null },
    data: { status: dismissed ? "DISMISSED" : "READY" },
  });
  appleBack(accountId, "notice", dismissed ? "apple_dismissed" : "apple_restored");
}

/** Removes an Apple account that has no invoices; its reports and products go with it. */
export async function removeAppleAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  if ((await prisma.invoice.count({ where: { appleAccountId: accountId } })) > 0) {
    appleBack(accountId, "error", "This account has invoices to Apple, kept for the record: it cannot be removed.");
  }
  await prisma.appleAccount.delete({ where: { id: accountId } });
  redirect("/admin/apple?notice=apple_removed");
}

export async function retryAppleInvoiceAction(accountId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  const account = await prisma.appleAccount.findUniqueOrThrow({ where: { id: accountId }, include: APPLE_ACCOUNT_INCLUDE });
  let notice = "retried";
  try {
    const invoice = await retryAppleInvoice(account, invoiceId);
    if (invoice.status === "FAILED") notice = "retry_failed";
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath(null, formData, notice));
}

export async function deleteAppleInvoiceAction(accountId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  const account = await prisma.appleAccount.findUniqueOrThrow({ where: { id: accountId }, include: APPLE_ACCOUNT_INCLUDE });
  let notice = "deleted";
  try {
    await deleteAppleInvoice(account, invoiceId);
  } catch (error) {
    if (!(error instanceof ApiError)) console.error("[fic-invoicing] unexpected error while deleting invoice", invoiceId, error);
    notice = error instanceof ApiError ? `delete_error:${error.code}:${error.message}` : "delete_error";
  }
  redirect(invoicesReturnPath(null, formData, notice));
}

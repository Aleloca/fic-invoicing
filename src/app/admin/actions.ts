"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { factorState } from "@/lib/admin-security";
import { createAdminSession, createPendingSession, destroyAdminSession, requireAdmin } from "@/lib/admin-session";
import { safeEqual } from "@/lib/crypto";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/errors";
import { CUSTOMER_CATEGORIES, type CustomerCategory } from "@/lib/fiscal/types";
import { OVERRIDABLE, type OverridableKey } from "@/lib/projects/config";
import {
  assignAppleProducts,
  checkAppleAccount,
  discoverAppleProducts,
  issueAppleInvoice,
  removeAppleAccount,
  saveAppleAccount,
  setAppleReportDismissed,
} from "@/lib/admin/apple";
import { removeCompany, updateCompany } from "@/lib/admin/companies";
import { disconnectFicAccount, ficConnectUrl, removeFicAccount, renameFicAccount } from "@/lib/admin/fic-accounts";
import { confirmNotInFicById, confirmProvisionalById, deleteInvoiceById, retryInvoiceById } from "@/lib/admin/invoices";
import { createProject, rotateApiKey, selectProjectCompany, setProjectDryRun, updateProject } from "@/lib/admin/projects";
import type { CompanySettings, ProjectUpdate } from "@/lib/admin/schemas";
import { clientIp } from "@/lib/client-ip";
import { isSafeNext } from "@/lib/oauth/fresh-auth";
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
    // An OAuth authorization in progress: the second step returns there with a fresh sign-in marker.
    const next = formData.get("next");
    await createPendingSession(isSafeNext(next) ? next : null);
    redirect("/admin/login/verify");
  }
  // Without a second factor there is no fresh sign-in: the OAuth authorization refuses anyway.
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
    redirect(`${back}?error=${encodeURIComponent(serviceError(error))}`);
  }
  redirect(`/admin/projects/${projectId}?notice=connected`);
}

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
    if (value) statements[category] = value;
  }
  return Object.keys(statements).length > 0 ? statements : null;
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

type InvoiceOwner = { projectId: string } | { appleAccountId: string };

async function retryOf(owner: InvoiceOwner, invoiceId: string, formData: FormData | undefined): Promise<void> {
  let notice = "retried";
  try {
    const invoice = await retryInvoiceById(invoiceId, owner);
    if (invoice.status === "FAILED") notice = "retry_failed";
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath("projectId" in owner ? owner.projectId : null, formData, notice));
}

async function deleteOf(owner: InvoiceOwner, invoiceId: string, formData: FormData | undefined): Promise<void> {
  let notice = "deleted";
  try {
    await deleteInvoiceById(invoiceId, owner);
  } catch (error) {
    if (!(error instanceof ApiError)) console.error("[fic-invoicing] unexpected error while deleting invoice", invoiceId, error);
    notice = error instanceof ApiError ? `delete_error:${error.code}:${error.message}` : "delete_error";
  }
  redirect(invoicesReturnPath("projectId" in owner ? owner.projectId : null, formData, notice));
}

export async function retryInvoiceAction(projectId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  await retryOf({ projectId }, invoiceId, formData);
}

/** The admin checked Fatture in Cloud: an invoice with an unknown outcome is not there. */
export async function confirmNotInFicAction(owner: InvoiceOwner, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  const projectId = "projectId" in owner ? String(owner.projectId) : null;
  const scope = projectId ? { projectId } : { appleAccountId: String((owner as { appleAccountId: string }).appleAccountId) };
  let notice = "outcome_cleared";
  try {
    await confirmNotInFicById(invoiceId, scope);
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath(projectId, formData, notice));
}

/** Confirms a provisional invoice from the panel, with the amount in the form (euros). */
export async function confirmProvisionalInvoiceAction(projectId: string, invoiceId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  let notice = "amount_confirmed";
  try {
    const euros = Number(String(formData.get("amountEuros") ?? "").replace(",", "."));
    if (!Number.isFinite(euros) || euros <= 0) throw new ApiError(422, "validation_error", "Enter an amount greater than zero");
    await confirmProvisionalById(invoiceId, { projectId }, Math.round(euros * 100));
  } catch (error) {
    notice = error instanceof ApiError ? `retry_error:${error.code}:${error.message}` : "retry_error";
  }
  redirect(invoicesReturnPath(projectId, formData, notice));
}

export async function deleteInvoiceAction(projectId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  await deleteOf({ projectId }, invoiceId, formData);
}

export async function retryAppleInvoiceAction(accountId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  await retryOf({ appleAccountId: accountId }, invoiceId, formData);
}

export async function deleteAppleInvoiceAction(accountId: string, invoiceId: string, formData?: FormData): Promise<void> {
  await requireAdmin();
  await deleteOf({ appleAccountId: accountId }, invoiceId, formData);
}

// ------------------------------------------------------------------ Apple accounts (App Store payouts)

const applePath = (accountId: string) => `/admin/apple/${accountId}`;

function appleBack(accountId: string, key: "notice" | "error", value: string): never {
  redirect(`${applePath(accountId)}?${key}=${encodeURIComponent(value)}`);
}

/** The account is gone: back to the list; any other service error is shown on the account page. */
function appleFailed(accountId: string, error: unknown): never {
  if (error instanceof ApiError && error.code === "not_found") redirect("/admin/apple");
  return appleBack(accountId, "error", serviceError(error));
}

const errorText = (error: unknown, fallback = "unknown error") => (error instanceof Error ? error.message : fallback);

/**
 * Creates (accountId null) or updates an Apple account. New or changed credentials are tested
 * against Apple; a new account starts after the latest report Apple has, unless a period is chosen.
 */
export async function saveAppleAccountAction(accountId: string | null, formData: FormData): Promise<void> {
  await requireAdmin();
  const text = (name: string) => String(formData.get(name) ?? "");
  const file = formData.get("privateKey");
  const uploaded = file instanceof File && file.size > 0 ? (await file.text()).trim() : "";
  let savedId: string;
  try {
    savedId = (
      await saveAppleAccount(accountId, {
        label: text("label"),
        issuerId: text("issuerId"),
        keyId: text("keyId"),
        vendorNumber: text("vendorNumber"),
        companyId: text("companyId"),
        itemName: text("itemName"),
        vatTypeId: idField(formData, "vatTypeId"),
        paymentAccountId: idField(formData, "paymentAccountId"),
        paymentMethodId: idField(formData, "paymentMethodId"),
        eiPaymentMethod: text("eiPaymentMethod"),
        statement: text("statement"),
        customer: {
          name: text("customerName"),
          vatNumber: text("customerVatNumber"),
          address: text("customerAddress"),
          zipCode: text("customerZipCode"),
          city: text("customerCity"),
          province: text("customerProvince"),
          countryCode: text("customerCountryCode"),
        },
        startPeriod: text("startPeriod").trim() || undefined,
        privateKey: uploaded || undefined,
        dryRun: formData.get("dryRun") === "on",
      })
    ).id;
  } catch (error) {
    if (accountId) appleFailed(accountId, error);
    redirect(`/admin/apple/new?error=${encodeURIComponent(serviceError(error))}`);
  }
  appleBack(savedId, "notice", accountId ? "apple_saved" : "apple_connected");
}

export async function checkAppleAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  let found: string[] = [];
  try {
    found = (await checkAppleAccount(accountId)).found;
  } catch (error) {
    appleBack(accountId, "error", `Check failed: ${errorText(error)}`);
  }
  appleBack(accountId, "notice", found.length > 0 ? "apple_found" : "apple_nothing_new");
}

export async function discoverAppleProductsAction(accountId: string): Promise<void> {
  await requireAdmin();
  try {
    await discoverAppleProducts(accountId);
  } catch (error) {
    appleBack(accountId, "error", `Could not read apps and reports: ${errorText(error)}`);
  }
  appleBack(accountId, "notice", "apple_products_found");
}

/**
 * Assigns apps (`app_<id>`) and products without an app (`product_<id>`) to projects; an empty
 * value leaves it unassigned. A field that is not in the form leaves its row as it is.
 */
export async function assignAppleProductsAction(accountId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const apps = new Map<string, { appId: string; projectId?: string | null; invoiceItemName?: string | null; invoiceDescription?: string | null }>();
  const products: { productId: string; projectId: string | null }[] = [];
  const appRow = (appId: string) => apps.get(appId) ?? apps.set(appId, { appId }).get(appId)!;
  for (const [name, value] of formData.entries()) {
    if (typeof value !== "string") continue;
    if (name.startsWith("app_")) appRow(name.slice(4)).projectId = value || null;
    else if (name.startsWith("appItem_")) appRow(name.slice(8)).invoiceItemName = value.trim().slice(0, 191) || null;
    else if (name.startsWith("appDescription_")) appRow(name.slice(15)).invoiceDescription = value.trim().slice(0, 1000) || null;
    else if (name.startsWith("product_")) products.push({ productId: name.slice(8), projectId: value || null });
  }
  try {
    await assignAppleProducts(accountId, { apps: [...apps.values()], products });
  } catch (error) {
    appleFailed(accountId, error);
  }
  appleBack(accountId, "notice", "apple_products_saved");
}

/** "1,18", "1.18" or "1 234,50" euro → cents. */
function euroCents(raw: string): number | null {
  const clean = raw.trim().replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}

/** Issues the invoice to Apple for a report: one `amount_<group key>` field per group of the report. */
export async function issueAppleInvoiceAction(accountId: string, reportId: string, formData: FormData): Promise<void> {
  await requireAdmin();
  const amounts: Record<string, number> = {};
  for (const [name, value] of formData.entries()) {
    if (!name.startsWith("amount_")) continue;
    const cents = euroCents(String(value));
    // An empty or malformed amount is a form problem: the service only knows cents.
    if (cents === null) appleBack(accountId, "error", "Type every amount in euro, for example 1,18.");
    amounts[name.slice(7)] = cents;
  }
  let notice = "apple_issued";
  try {
    const invoice = await issueAppleInvoice(accountId, reportId, {
      amounts,
      date: String(formData.get("date") ?? ""),
      transactionId: String(formData.get("transactionId") ?? ""),
    });
    if (invoice.status === "FAILED") notice = "apple_failed";
  } catch (error) {
    appleBack(accountId, "error", errorText(error, "Could not issue the invoice"));
  }
  appleBack(accountId, "notice", notice);
}

/** Marks a report as invoiced by hand, or (undo) ready again. */
export async function setAppleReportDismissedAction(accountId: string, reportId: string, dismissed: boolean): Promise<void> {
  await requireAdmin();
  try {
    await setAppleReportDismissed(accountId, reportId, dismissed);
  } catch (error) {
    appleFailed(accountId, error);
  }
  appleBack(accountId, "notice", dismissed ? "apple_dismissed" : "apple_restored");
}

/** Removes an Apple account that has no invoices; its reports and products go with it. */
export async function removeAppleAccountAction(accountId: string): Promise<void> {
  await requireAdmin();
  try {
    await removeAppleAccount(accountId);
  } catch (error) {
    appleFailed(accountId, error);
  }
  redirect("/admin/apple?notice=apple_removed");
}

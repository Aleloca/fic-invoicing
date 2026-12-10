import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appleAccountInputSchema,
  appleKeyUploadLink,
  assignAppleProducts,
  getAppleAccountDetail,
  issueAppleInvoice,
  listAppleAccounts,
  removeAppleAccount,
  saveAppleAccount,
  setAppleAccountDryRun,
  setAppleReportDismissed,
} from "@/lib/admin/apple";
import {
  confirmProvisionalById,
  deleteInvoiceById,
  getInvoice,
  listInvoices,
  retryInvoiceById,
  sendTestInvoice,
} from "@/lib/admin/invoices";
import { getOverview } from "@/lib/admin/overview";
import { APPLE_DISTRIBUTION_INTERNATIONAL } from "@/lib/appstore/payload";
import { encrypt } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { CUSTOMER_CATEGORIES } from "@/lib/fiscal/types";
import { createInvoiceSchema } from "@/lib/invoices/schema";
import { prisma } from "@/lib/prisma";
import { createProject, hasTestDb, resetDb } from "../helpers/db";
import { installFicMock } from "../helpers/fic-mock";

const apple = vi.hoisted(() => ({ suggest: vi.fn() }));
vi.mock("@/lib/appstore/check", async (original) => ({
  ...(await original<typeof import("@/lib/appstore/check")>()),
  suggestStartPeriod: apple.suggest,
  discoverProducts: vi.fn(async () => 0),
}));

vi.mock("@/lib/admin-session", () => ({ isAdmin: async () => true, requireAdmin: async () => undefined }));

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected a rejection");
}

const APPLE_INPUT = {
  label: "Apple",
  issuerId: "issuer-1",
  keyId: "KEY123",
  vendorNumber: "93804615",
  itemName: "Distribuzione applicazioni mobili",
  eiPaymentMethod: "MP05",
  customer: { ...APPLE_DISTRIBUTION_INTERNATIONAL },
};

async function appleAccount(companyId: string | null, dryRun = true) {
  return prisma.appleAccount.create({
    data: {
      label: "Apple",
      issuerId: "issuer-1",
      keyId: "KEY123",
      privateKeyEnc: encrypt("-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY-----"),
      vendorNumber: "93804615",
      companyId,
      dryRun,
      customer: { ...APPLE_DISTRIBUTION_INTERNATIONAL },
      nextPeriod: "2026-11",
    },
  });
}

describe("sample customers", () => {
  it("every category has a default that passes the invoice schema (via sendTestInvoice input)", async () => {
    const { sampleCustomer } = await import("@/lib/admin/invoices");
    for (const category of CUSTOMER_CATEGORIES) {
      const parsed = createInvoiceSchema.safeParse({
        idempotencyKey: "k",
        amountCents: 1000,
        description: "d",
        customer: sampleCustomer(category),
      });
      expect(parsed.success, `${category}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });
});

describe.skipIf(!hasTestDb)("admin services: invoices, Apple, overview (integration)", () => {
  beforeEach(async () => {
    await resetDb();
    installFicMock();
    apple.suggest.mockReset();
    apple.suggest.mockResolvedValue({ start: "2026-05" });
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  async function invoiceRow(projectId: string, data: Partial<Parameters<typeof prisma.invoice.create>[0]["data"]> = {}) {
    return prisma.invoice.create({
      data: {
        projectId,
        idempotencyKey: `k-${Math.random()}`,
        status: "ISSUED",
        customerCategory: "IT_PRIVATE",
        amountCents: 1000,
        description: "x",
        requestPayload: {},
        dryRun: false,
        ...data,
      } as Parameters<typeof prisma.invoice.create>[0]["data"],
    });
  }

  describe("listInvoices", () => {
    it("leaves DELETED out of the default list, and counts every status", async () => {
      const { project } = await createProject();
      await invoiceRow(project.id);
      await invoiceRow(project.id, { status: "FAILED" });
      await invoiceRow(project.id, { status: "DELETED" });
      const all = await listInvoices({ status: undefined });
      expect(all.invoices.map((i) => i.status).sort()).toEqual(["FAILED", "ISSUED"]);
      expect(all.counts).toEqual({ ISSUED: 1, PENDING: 0, FAILED: 1, DELETED: 1 });
      expect(all.live).toEqual({ count: 1, amountCents: 1000, stampDutyCents: 0 });
      expect(all.invoices[0]).toMatchObject({ projectId: project.id, projectName: project.name, appleAccountLabel: null });
      const deleted = await listInvoices({ status: "DELETED" });
      expect(deleted.invoices).toHaveLength(1);
      expect(deleted.invoices[0].deletable).toBe(false);
      expect(all.page).toBe(1);
      expect(all.pageCount).toBe(1);
    });

    it("uses Rome-midnight bounds: 23:30 Rome on `to` is in, the next day is out", async () => {
      const { project } = await createProject();
      // 2026-11-10 23:30 in Rome (UTC+1) = 22:30Z; 2026-11-11 00:30 Rome = 2026-11-10T23:30Z.
      const inside = await invoiceRow(project.id, { createdAt: new Date("2026-11-10T22:30:00Z") });
      await invoiceRow(project.id, { createdAt: new Date("2026-11-10T23:30:00Z") });
      const before = await invoiceRow(project.id, { createdAt: new Date("2026-11-09T22:30:00Z") });
      const result = await listInvoices({ from: "2026-11-10", to: "2026-11-10" });
      expect(result.invoices.map((i) => i.id).sort()).toEqual([inside.id].sort());
      expect(result.invoices.map((i) => i.id)).not.toContain(before.id);
    });

    it("refuses bad filters with a 422 instead of failing", async () => {
      for (const bad of [{ from: "2026-13-45" }, { to: "nope" }, { page: Infinity }, { page: 0 }, { page: 1.5 }, { page: 1e9 }, { status: "WRONG" as never }]) {
        const error = await rejection(listInvoices(bad));
        expect(error.status, JSON.stringify(bad)).toBe(422);
      }
    });

    it("filters by project, and by Apple account", async () => {
      const a = await createProject();
      const b = await createProject();
      await invoiceRow(a.project.id);
      await invoiceRow(b.project.id);
      const apple = await appleAccount(null);
      await prisma.invoice.create({
        data: {
          appleAccountId: apple.id,
          idempotencyKey: "apple-1",
          status: "ISSUED",
          customerCategory: "EU_PRIVATE",
          amountCents: 500,
          description: "x",
          requestPayload: {},
          dryRun: false,
        },
      });
      expect((await listInvoices({ projectId: a.project.id })).invoices).toHaveLength(1);
      const onlyApple = await listInvoices({ appleAccountId: apple.id });
      expect(onlyApple.invoices).toHaveLength(1);
      expect(onlyApple.invoices[0].appleAccountLabel).toBe("Apple");
    });
  });

  describe("invoice by id", () => {
    it("getInvoice returns the owner and whether it can be deleted; unknown is 404", async () => {
      const { project } = await createProject();
      const row = await invoiceRow(project.id);
      const found = await getInvoice(row.id);
      expect(found).toMatchObject({ id: row.id, projectId: project.id, appleAccountId: null, deletable: true });
      expect((await rejection(getInvoice("nope"))).status).toBe(404);
    });

    it("deleteInvoiceById resolves the owner; a mismatching owner scope is a 404", async () => {
      const { project } = await createProject({ dryRun: true });
      const other = await createProject();
      const row = await invoiceRow(project.id, { dryRun: true });
      expect((await rejection(deleteInvoiceById(row.id, { projectId: other.project.id }))).status).toBe(404);
      const deleted = await deleteInvoiceById(row.id);
      expect(deleted.status).toBe("DELETED");
    });

    it("confirmProvisionalById confirms with a new amount; a mismatching owner scope is a 404", async () => {
      const { project } = await createProject({ dryRun: true });
      const other = await createProject();
      const row = await invoiceRow(project.id, { dryRun: true, provisional: true, amountCents: 1000 });
      expect((await rejection(confirmProvisionalById(row.id, { projectId: other.project.id }, 990))).status).toBe(404);
      const confirmed = await confirmProvisionalById(row.id, { projectId: project.id }, 990);
      expect(confirmed).toMatchObject({ id: row.id, provisional: false, amountCents: 990 });
    });

    it("retryInvoiceById refuses an invoice that is not failed", async () => {
      const { project } = await createProject();
      const row = await invoiceRow(project.id);
      const error = await rejection(retryInvoiceById(row.id));
      expect(error.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe("sendTestInvoice", () => {
    it("creates a dry-run row on a live project and only calls the FIC totals endpoint", async () => {
      const fic = installFicMock();
      const { project } = await createProject({ dryRun: false });
      const invoice = await sendTestInvoice(project.id, { category: "IT_PRIVATE" });
      expect(invoice.dryRun).toBe(true);
      expect(invoice.amountCents).toBe(1000);
      expect(invoice.idempotencyKey.startsWith("mcp-test-")).toBe(true);
      expect(fic.callsTo(/\/issued_documents\/totals$/)).toHaveLength(1);
      expect(fic.callsTo(/\/issued_documents$/)).toHaveLength(0);
      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
      expect(row.dryRun).toBe(true);
      expect(row.description).toBe("Test invoice");
    });

    it("overrides the sample customer and turns bad data into a 422", async () => {
      const { project } = await createProject();
      const error = await rejection(sendTestInvoice(project.id, { category: "IT_PRIVATE", customer: { fiscalCode: "bad" } }));
      expect(error.status).toBe(422);
      expect((await rejection(sendTestInvoice("nope", { category: "IT_PRIVATE" }))).status).toBe(404);
    });
  });

  describe("Apple", () => {
    it("refuses a new account without a private key", async () => {
      const error = await rejection(saveAppleAccount(null, APPLE_INPUT));
      expect(error.status).toBe(422);
      expect(error.message).toMatch(/private key/i);
    });

    it("validates the input: unknown keys, key shape, start period", async () => {
      expect(appleAccountInputSchema.safeParse({ ...APPLE_INPUT, extra: 1 }).success).toBe(false);
      expect(appleAccountInputSchema.safeParse({ ...APPLE_INPUT, privateKey: "nope" }).success).toBe(false);
      expect(appleAccountInputSchema.safeParse({ ...APPLE_INPUT, startPeriod: "2026" }).success).toBe(false);
      expect(
        appleAccountInputSchema.safeParse({ ...APPLE_INPUT, privateKey: "-----BEGIN PRIVATE KEY-----", startPeriod: "2026-11" }).success,
      ).toBe(true);
      expect((await rejection(saveAppleAccount(null, { ...APPLE_INPUT, vendorNumber: "abc" }))).message).toMatch(/vendorNumber: digits only/);
    });

    describe("saveAppleAccount", () => {
      const KEY = "-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY-----";

      it("creates in dry run by default, tests the key, and starts after the suggested period", async () => {
        const created = await saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY });
        expect(created.dryRun).toBe(true);
        expect(created.nextPeriod).toBe("2026-05");
        expect(apple.suggest).toHaveBeenCalledTimes(1);
        expect((await saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY, dryRun: false })).dryRun).toBe(false);
      });

      it("starts at the chosen period instead of the suggested one", async () => {
        const created = await saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY, startPeriod: "2026-09" });
        expect(created.nextPeriod).toBe("2026-09");
      });

      it("keeps dry run on update when omitted, even after it was turned off", async () => {
        const created = await saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY });
        await setAppleAccountDryRun(created.id, false);
        const updated = await saveAppleAccount(created.id, { ...APPLE_INPUT, label: "Renamed" });
        expect(updated).toMatchObject({ label: "Renamed", dryRun: false });
        expect((await saveAppleAccount(created.id, { ...APPLE_INPUT, dryRun: true })).dryRun).toBe(true);
      });

      it("tests Apple again only when the credentials change", async () => {
        const created = await saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY });
        apple.suggest.mockClear();
        const same = await saveAppleAccount(created.id, { ...APPLE_INPUT, label: "Renamed" });
        expect(apple.suggest).not.toHaveBeenCalled();
        expect(same.nextPeriod).toBe("2026-05");
        await saveAppleAccount(created.id, { ...APPLE_INPUT, keyId: "OTHER" });
        expect(apple.suggest).toHaveBeenCalledTimes(1);
        await saveAppleAccount(created.id, { ...APPLE_INPUT, privateKey: KEY });
        expect(apple.suggest).toHaveBeenCalledTimes(2);
        // The existing period stays when only the credentials change.
        expect((await listAppleAccounts())[0].nextPeriod).toBe("2026-05");
      });

      it("turns a refused key into a 422 and saves nothing", async () => {
        apple.suggest.mockRejectedValue(new Error("Unauthorized"));
        const error = await rejection(saveAppleAccount(null, { ...APPLE_INPUT, privateKey: KEY }));
        expect(error.status).toBe(422);
        expect(error.message).toBe("App Store Connect refused the key: Unauthorized");
        expect(await prisma.appleAccount.count()).toBe(0);
      });
    });

    it("lists and details accounts, flips dry run, and reports upload links", async () => {
      const { project } = await createProject();
      const account = await appleAccount(project.companyId);
      expect((await listAppleAccounts())[0]).toMatchObject({
        id: account.id,
        companyName: project.company!.name,
        dryRun: true,
        reportsReady: 0,
      });
      const detail = await getAppleAccountDetail(account.id);
      expect(detail.settings).toMatchObject({ keyId: "KEY123", hasPrivateKey: true, vendorNumber: "93804615" });
      expect(JSON.stringify(detail)).not.toContain("PRIVATE KEY");
      expect((await setAppleAccountDryRun(account.id, false)).dryRun).toBe(false);
      process.env.PUBLIC_BASE_URL ??= "https://fic.example.com";
      expect(appleKeyUploadLink(null)).toMatch(/\/admin\/apple\/new$/);
      expect(appleKeyUploadLink(account.id)).toMatch(new RegExp(`/admin/apple/${account.id}$`));
      expect((await rejection(getAppleAccountDetail("nope"))).status).toBe(404);
    });

    it("assigns apps and products to projects, changing only the listed rows, and rejects unknown projects", async () => {
      const { project } = await createProject();
      const account = await appleAccount(project.companyId);
      const app = await prisma.appleApp.create({ data: { accountId: account.id, appleId: "1", sku: "a", name: "App One" } });
      const other = await prisma.appleApp.create({ data: { accountId: account.id, appleId: "2", sku: "b", name: "App Two" } });
      const product = await prisma.appleProduct.create({
        data: { accountId: account.id, appleId: "10", sku: "a_pro", title: "Pro", appId: app.id },
      });
      await assignAppleProducts(account.id, {
        apps: [{ appId: app.id, projectId: project.id, invoiceItemName: "Item" }],
        products: [{ productId: product.id, projectId: project.id }],
      });
      expect(await prisma.appleApp.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ projectId: project.id, invoiceItemName: "Item" });
      expect((await prisma.appleApp.findUniqueOrThrow({ where: { id: other.id } })).projectId).toBeNull();
      expect((await prisma.appleProduct.findUniqueOrThrow({ where: { id: product.id } })).projectId).toBe(project.id);
      const error = await rejection(assignAppleProducts(account.id, { apps: [{ appId: app.id, projectId: "ghost" }] }));
      expect(error.status).toBe(422);
    });

    it("issueAppleInvoice: a missing group amount is a 422, an unassigned product too", async () => {
      const { project } = await createProject();
      const account = await appleAccount(project.companyId);
      const line = { appleId: "10", sku: "a_pro", title: "Pro", currency: "EUR", amount: 5, units: 1, countries: ["IT"] };
      const report = await prisma.appStoreReport.create({
        data: {
          accountId: account.id,
          period: "2026-11",
          periodStart: new Date("2026-10-01"),
          periodEnd: new Date("2026-10-31"),
          lines: [line],
        },
      });
      const product = await prisma.appleProduct.create({ data: { accountId: account.id, appleId: "10", sku: "a_pro", title: "Pro" } });
      const unassigned = await rejection(issueAppleInvoice(account.id, report.id, { amounts: {}, date: "2026-11-10" }));
      expect(unassigned.status).toBe(422);
      expect(unassigned.message).toMatch(/Assign every product/);

      await prisma.appleProduct.update({ where: { id: product.id }, data: { projectId: project.id } });
      const detail = await getAppleAccountDetail(account.id);
      const [ready] = detail.reports;
      expect(ready).toMatchObject({ period: "2026-11", status: "READY" });
      expect(ready.groups).toEqual([
        expect.objectContaining({ key: `project:${project.id}`, projectName: project.name, appName: null, itemName: null }),
      ]);
      const missing = await rejection(issueAppleInvoice(account.id, report.id, { amounts: {}, date: "2026-11-10" }));
      expect(missing.status).toBe(422);
      expect(missing.message).toMatch(/^amounts\.project:.*: must be a positive integer number of cents/);
      const badDate = await rejection(
        issueAppleInvoice(account.id, report.id, { amounts: { [`project:${project.id}`]: 100 }, date: "10/11/2026" }),
      );
      expect(badDate.status).toBe(422);
      expect((await rejection(issueAppleInvoice(account.id, "nope", { amounts: {}, date: "2026-11-10" }))).status).toBe(404);
    });

    it("dismisses and restores a report, and removes an account with no invoices", async () => {
      const account = await appleAccount(null);
      const report = await prisma.appStoreReport.create({
        data: { accountId: account.id, period: "2026-11", periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31"), lines: [] },
      });
      await setAppleReportDismissed(account.id, report.id, true);
      expect((await prisma.appStoreReport.findUniqueOrThrow({ where: { id: report.id } })).status).toBe("DISMISSED");
      await setAppleReportDismissed(account.id, report.id, false);
      expect((await prisma.appStoreReport.findUniqueOrThrow({ where: { id: report.id } })).status).toBe("READY");
      await removeAppleAccount(account.id);
      expect(await prisma.appleAccount.count()).toBe(0);
    });

    it("keeps an account that has invoices", async () => {
      const account = await appleAccount(null);
      await prisma.invoice.create({
        data: {
          appleAccountId: account.id,
          idempotencyKey: "x",
          status: "ISSUED",
          customerCategory: "IT_PRIVATE",
          amountCents: 1,
          description: "x",
          requestPayload: {},
          dryRun: false,
        },
      });
      expect((await rejection(removeAppleAccount(account.id))).status).toBe(409);
    });
  });

  describe("getOverview", () => {
    it("reports the package version and the counters", async () => {
      const { project } = await createProject();
      await invoiceRow(project.id, { status: "FAILED" });
      const overview = await getOverview();
      expect(overview.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
      expect(overview.projects).toHaveLength(1);
      expect(overview.ficAccounts).toHaveLength(1);
      expect(overview.failedInvoices).toBe(1);
      expect(overview.appleReportsReady).toBe(0);
      expect(overview.secondFactorEnabled).toBe(false);
      expect(overview.staleProvisionalInvoices).toBe(0);
    });

    it("counts provisional invoices waiting for more than 24 hours", async () => {
      const { project } = await createProject();
      const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000);
      await invoiceRow(project.id, { provisional: true, createdAt: hoursAgo(25) });
      await invoiceRow(project.id, { provisional: true, createdAt: hoursAgo(1) });
      await invoiceRow(project.id, { provisional: false, createdAt: hoursAgo(30) });
      expect((await getOverview()).staleProvisionalInvoices).toBe(1);
    });
  });
});

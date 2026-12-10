import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getInvoice, PATCH as patchInvoice } from "@/app/api/v1/invoices/[id]/route";
import { GET as getPdf } from "@/app/api/v1/invoices/[id]/pdf/route";
import { POST as retry } from "@/app/api/v1/invoices/[id]/retry/route";
import { POST as createInvoice } from "@/app/api/v1/invoices/route";
import { GET as health } from "@/app/api/v1/health/route";
import { apiRateLimiter } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createProject, hasTestDb, resetDb } from "../helpers/db";
import { installFicMock } from "../helpers/fic-mock";
import { apiRequest, params } from "../helpers/http";

const body = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: "order-1",
  externalRef: "ext-1",
  amountCents: 10000,
  description: "Consulting",
  customer: {
    category: "IT_PRIVATE",
    firstName: "Mario",
    lastName: "Rossi",
    fiscalCode: "RSSMRA85T10A562S",
    address: "Via Roma 1",
    zipCode: "00100",
    city: "Roma",
    province: "RM",
    countryCode: "IT",
    email: "mario@example.com",
  },
  ...overrides,
});

interface SentDocument {
  data: {
    stamp_duty: number;
    items_list: { code: string; name: string; net_price: number; vat: { id: number } }[];
    payments_list: { amount: number }[];
  };
}

const post = (apiKey: string | undefined, payload: unknown) =>
  createInvoice(apiRequest("/api/v1/invoices", { method: "POST", apiKey, body: payload }));

describe.skipIf(!hasTestDb)("public API (integration)", () => {
  beforeEach(async () => {
    await resetDb();
    apiRateLimiter().reset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await resetDb();
    await prisma.$disconnect();
  });

  it("health check needs no auth", async () => {
    const res = await health();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", database: "ok" });
  });

  describe("authentication", () => {
    it("401 without or with a wrong key, using the standard error shape", async () => {
      installFicMock();
      const missing = await post(undefined, body());
      expect(missing.status).toBe(401);
      expect(await missing.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });

      const wrong = await post("fici_wrong", body());
      expect(wrong.status).toBe(401);
      expect((await wrong.json()).error.code).toBe("unauthorized");
    });

    it("403 for a disabled project", async () => {
      const { apiKey } = await createProject({ active: false });
      const res = await post(apiKey, body());
      expect(res.status).toBe(403);
    });

    it("projects cannot see each other's invoices (404)", async () => {
      const fic = installFicMock();
      const a = await createProject();
      const b = await createProject();
      const created = await (await post(a.apiKey, body())).json();

      const asOwner = await getInvoice(apiRequest(`/api/v1/invoices/${created.id}`, { apiKey: a.apiKey }), params({ id: created.id }));
      expect(asOwner.status).toBe(200);

      for (const res of [
        await getInvoice(apiRequest(`/x`, { apiKey: b.apiKey }), params({ id: created.id })),
        await getPdf(apiRequest(`/x`, { apiKey: b.apiKey }), params({ id: created.id })),
        await retry(apiRequest(`/x`, { method: "POST", apiKey: b.apiKey }), params({ id: created.id })),
      ]) {
        expect(res.status).toBe(404);
        expect((await res.json()).error.code).toBe("not_found");
      }
      expect(fic.callsTo(/preview_url/, "GET")).toHaveLength(0);
    });

    it("rate limits per key with 429 and Retry-After", async () => {
      process.env.RATE_LIMIT_PER_MINUTE = "1000";
      const { apiKey } = await createProject();
      const limiter = apiRateLimiter();
      for (let i = 0; i < 1000; i++) limiter.hit((await import("@/lib/api-key")).hashApiKey(apiKey));
      const res = await getInvoice(apiRequest("/x", { apiKey }), params({ id: "nope" }));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBeTruthy();
    });
  });

  describe("create", () => {
    it("issues an invoice: totals pre-check, then create: 201, stamp duty line, number, payload purged", async () => {
      const fic = installFicMock();
      const { project, apiKey } = await createProject();
      const res = await post(apiKey, body());
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json).toMatchObject({
        status: "ISSUED",
        number: "1/T",
        ficDocumentId: 5001,
        amountCents: 10000,
        stampDutyCents: 200,
        dryRun: false,
        errorMessage: null,
        externalRef: "ext-1",
      });

      const ficPaths = fic.state.calls.filter((c) => c.url.hostname === "fic.test").map((c) => c.url.pathname);
      expect(ficPaths).toEqual([
        `/c/${project.company!.ficCompanyId}/issued_documents/totals`,
        `/c/${project.company!.ficCompanyId}/issued_documents`,
      ]);
      const [totalsCall] = fic.callsTo(/\/issued_documents\/totals$/);
      const [call] = fic.callsTo(new RegExp(`^/c/${project.company!.ficCompanyId}/issued_documents$`));
      expect(call.authorization).toBe("Bearer access-0");
      expect(totalsCall.body).toEqual({ data: (call.body as SentDocument).data });
      expect(Object.keys(call.body as object)).toEqual(["data"]);

      // CHARGED_TO_CUSTOMER (default): €100 line + €2 bollo line, stamp declared, paid €102.
      const data = (call.body as SentDocument).data;
      expect(data.stamp_duty).toBe(2);
      expect(data.items_list.map((i) => [i.code, i.net_price, i.vat.id])).toEqual([
        ["ITEM", 100, 10],
        ["BOLLO", 2, 40],
      ]);
      expect(data.payments_list[0].amount).toBe(102);

      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: json.id } });
      expect(row.requestPayload).toBeNull();
      expect(row.attempts).toBe(1);
    });

    it("INCLUDED stamp duty: line = amount, stamp declared, payment = amount, response keeps the caller's amount", async () => {
      const fic = installFicMock();
      const { project, apiKey } = await createProject({ stampDutyMode: "INCLUDED", stampDutyVatTypeId: null });
      const res = await post(apiKey, body());
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ status: "ISSUED", amountCents: 10000, stampDutyCents: 200 });

      const [call] = fic.callsTo(new RegExp(`^/c/${project.company!.ficCompanyId}/issued_documents$`));
      const data = (call.body as SentDocument).data;
      expect(data.stamp_duty).toBe(2);
      expect(data.items_list).toHaveLength(1);
      expect(data.items_list[0].net_price).toBe(100);
      expect(data.payments_list[0].amount).toBe(100);
    });

    it("CHARGED_TO_CUSTOMER without a stamp duty VAT type: 409 tenant_not_configured when the stamp applies", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject({ stampDutyVatTypeId: null });
      const res = await post(apiKey, body());
      expect(res.status).toBe(409);
      const json = await res.json();
      expect(json.error.code).toBe("tenant_not_configured");
      expect(json.error.message).toMatch(/stamp duty VAT type/);
      expect(await prisma.invoice.count()).toBe(0);
      expect(fic.callsTo(/issued_documents/)).toHaveLength(0);

      // Below the threshold no stamp is due: the invoice is issued.
      const small = await post(apiKey, body({ idempotencyKey: "order-small", amountCents: 5000 }));
      expect(small.status).toBe(201);
      expect(await small.json()).toMatchObject({ status: "ISSUED", stampDutyCents: 0 });
    });

    it("totals mismatch: FAILED with both amounts, nothing created in FIC", async () => {
      const fic = installFicMock();
      fic.state.amountDueOverride = 100;
      const { apiKey } = await createProject();
      const res = await post(apiKey, body());
      expect(res.status).toBe(502);
      const json = await res.json();
      expect(json).toMatchObject({ status: "FAILED", ficDocumentId: null, number: null, error: { code: "fic_error" } });
      expect(json.errorMessage).toContain("€102.00");
      expect(json.errorMessage).toContain("€100.00");
      expect(fic.callsTo(/\/issued_documents\/totals$/)).toHaveLength(1);
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(0);
      expect(fic.state.nextNumber).toBe(1);
    });

    it("totals rejected by FIC: FAILED with the FIC message, nothing created", async () => {
      const fic = installFicMock({ failTotalsWith: 422 });
      const { apiKey } = await createProject();
      const res = await post(apiKey, body());
      expect(res.status).toBe(502);
      const json = await res.json();
      expect(json.status).toBe("FAILED");
      expect(json.errorMessage).toContain("FIC HTTP 422: Totals failed");
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(0);
    });

    it("is idempotent per project: same key returns the existing invoice with 200", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject();
      const first = await post(apiKey, body());
      const second = await post(apiKey, body({ amountCents: 999 }));
      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      const [a, b] = [await first.json(), await second.json()];
      expect(b.id).toBe(a.id);
      expect(b.amountCents).toBe(10000);
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(1);
      expect(await prisma.invoice.count()).toBe(1);
    });

    it("the same idempotency key in another project is a different invoice", async () => {
      installFicMock();
      const a = await createProject();
      const b = await createProject();
      const ra = await (await post(a.apiKey, body())).json();
      const rb = await (await post(b.apiKey, body())).json();
      expect(ra.id).not.toBe(rb.id);
    });

    it("concurrent requests with the same key create one invoice", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject();
      const responses = await Promise.all([post(apiKey, body()), post(apiKey, body()), post(apiKey, body())]);
      const ids = new Set(await Promise.all(responses.map(async (r) => (await r.json()).id)));
      expect(ids.size).toBe(1);
      expect(await prisma.invoice.count()).toBe(1);
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(1);
    });

    it("FIC failure: row FAILED, 502 with the invoice; repeating the key returns it as is; retry issues it", async () => {
      const fic = installFicMock({ failCreateWith: 422 });
      const { apiKey } = await createProject();
      const res = await post(apiKey, body());
      expect(res.status).toBe(502);
      const failed = await res.json();
      expect(failed).toMatchObject({ status: "FAILED", error: { code: "fic_error" } });
      expect(failed.errorMessage).toContain("FIC HTTP 422");

      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: failed.id } });
      expect(row.requestPayload).not.toBeNull();

      const again = await post(apiKey, body());
      expect(again.status).toBe(200);
      expect((await again.json()).status).toBe("FAILED");
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(1);

      fic.state.failCreateWith = 0;
      const retried = await retry(apiRequest("/x", { method: "POST", apiKey }), params({ id: failed.id }));
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ status: "ISSUED", attempts: 2, errorMessage: null });

      const notFailed = await retry(apiRequest("/x", { method: "POST", apiKey }), params({ id: failed.id }));
      expect(notFailed.status).toBe(409);
    });

    it("dry run validates with the totals endpoint and never creates a document; caller can force it, not disable it", async () => {
      const fic = installFicMock();
      const live = await createProject({ dryRun: false, sendToSdi: true });
      const forcedRes = await post(live.apiKey, body({ dryRun: true }));
      expect(forcedRes.status).toBe(201);
      expect(await forcedRes.json()).toMatchObject({
        status: "ISSUED",
        dryRun: true,
        ficDocumentId: null,
        number: null,
        stampDutyCents: 200,
        sdi: { sentAt: null, error: null },
      });

      const dry = await createProject({ dryRun: true });
      const notOverridden = await (await post(dry.apiKey, body({ dryRun: false }))).json();
      expect(notOverridden).toMatchObject({ status: "ISSUED", dryRun: true, ficDocumentId: null, number: null });

      expect(fic.callsTo(/\/issued_documents\/totals$/)).toHaveLength(2);
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(0);
      expect(fic.callsTo(/\/e_invoice\/send$/)).toHaveLength(0);

      const pdf = await getPdf(apiRequest("/x", { apiKey: dry.apiKey }), params({ id: notOverridden.id }));
      expect(pdf.status).toBe(409);
    });

    it("dry run with a totals mismatch is FAILED", async () => {
      const fic = installFicMock();
      fic.state.amountDueOverride = 50;
      const { apiKey } = await createProject({ dryRun: true });
      const json = await (await post(apiKey, body())).json();
      expect(json).toMatchObject({ status: "FAILED", dryRun: true });
      expect(json.errorMessage).toMatch(/does not match the amount due/);
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(0);
    });

    it("validation errors: 422 with details; invalid JSON: 400", async () => {
      const { apiKey } = await createProject();
      const res = await post(apiKey, body({ amountCents: -1 }));
      expect(res.status).toBe(422);
      const json = await res.json();
      expect(json.error.code).toBe("validation_error");
      expect(json.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: "amountCents" })]));

      const bad = await createInvoice(
        apiRequest("/api/v1/invoices", { method: "POST", apiKey, body: "{not json" }),
      );
      expect(bad.status).toBe(400);
      expect(await prisma.invoice.count()).toBe(0);
    });

    it("unconfigured or disconnected projects are refused before creating a row", async () => {
      installFicMock();
      const unconfigured = await createProject({ paymentAccountId: null });
      const r1 = await post(unconfigured.apiKey, body());
      expect(r1.status).toBe(409);
      expect((await r1.json()).error.code).toBe("tenant_not_configured");

      const reconnect = await createProject({ needsReconnect: true });
      const r2 = await post(reconnect.apiKey, body());
      expect((await r2.json()).error.code).toBe("fic_reconnect_required");
      expect(await prisma.invoice.count()).toBe(0);
    });

    it("provisional: created and marked PROVVISORIA in FIC, never sent to SDI even with sendToSdi", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject({ sendToSdi: true });
      const res = await post(apiKey, body({ provisional: true, amountCents: 5000 }));
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.provisional).toBe(true);
      expect(json.sdi.sentAt).toBeNull();
      expect(fic.callsTo(/\/e_invoice\/send$/)).toHaveLength(0);
      const [created] = fic.callsTo(/issued_documents$/);
      expect((created.body as { data: { subject: string } }).data.subject).toBe(`PROVVISORIA · fic-invoicing:${json.id}`);
    });

    it("provisional: not provisional by default", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject();
      const json = await (await post(apiKey, body())).json();
      expect(json.provisional).toBe(false);
      const [created] = fic.callsTo(/issued_documents$/);
      expect((created.body as { data: { subject: string } }).data.subject).toBe(`fic-invoicing:${json.id}`);
    });

    it("provisional must be a boolean", async () => {
      installFicMock();
      const { apiKey } = await createProject();
      const res = await post(apiKey, body({ provisional: "yes" }));
      expect(res.status).toBe(422);
      expect((await res.json()).error.code).toBe("validation_error");
    });

    it("unknown outcome on a provisional invoice: retry finds the PROVVISORIA document and keeps the flag", async () => {
      const fic = installFicMock({ createSavesThenFails: 504 });
      const { apiKey } = await createProject();
      const res = await post(apiKey, body({ provisional: true, amountCents: 5000 }));
      expect(res.status).toBe(502);
      const failed = await res.json();
      fic.state.createSavesThenFails = 0;
      const retried = await retry(apiRequest("/x", { method: "POST", apiKey }), params({ id: failed.id }));
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ status: "ISSUED", provisional: true });
      expect(fic.callsTo(/issued_documents$/)).toHaveLength(1);
    });

    it("sends to SDI when enabled", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject({ sendToSdi: true });
      const json = await (await post(apiKey, body())).json();
      expect(json.sdi.sentAt).not.toBeNull();
      expect(fic.callsTo(/\/e_invoice\/send$/)).toHaveLength(1);
    });
  });

  describe("confirm", () => {
    const patch = (apiKey: string, id: string, payload: unknown) =>
      patchInvoice(apiRequest(`/api/v1/invoices/${id}`, { method: "PATCH", apiKey, body: payload }), params({ id }));
    const puts = (fic: ReturnType<typeof installFicMock>) => fic.callsTo(/\/issued_documents\/\d+$/, "PUT");
    interface PutBody {
      data: { subject: string; items_list: { net_price?: number; gross_price?: number }[]; payments_list: { amount: number }[] };
    }
    const provisional = async (setup: Parameters<typeof createProject>[0] = {}, amountCents = 10000) => {
      const fic = installFicMock();
      const { apiKey, project } = await createProject({ stampDutyMode: "INCLUDED", stampDutyVatTypeId: null, ...setup });
      const created = await (await post(apiKey, body({ provisional: true, amountCents }))).json();
      return { fic, apiKey, project, created: created as { id: string; ficDocumentId: number } };
    };

    it("changes the amount in FIC and confirms", async () => {
      const { fic, apiKey, created } = await provisional({}, 7000);
      const res = await patch(apiKey, created.id, { amountCents: 6950, confirm: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: created.id, amountCents: 6950, provisional: false, status: "ISSUED" });
      const [put] = puts(fic);
      const data = (put.body as PutBody).data;
      expect(data.items_list[0].net_price).toBe(69.5);
      expect(data.payments_list[0].amount).toBe(69.5);
      expect(data.subject).toBe(`fic-invoicing:${created.id}`);
      expect(await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ amountCents: 6950, provisional: false });
    });

    it("confirms without amount: PUT only clears the marker, amount unchanged", async () => {
      const { fic, apiKey, created } = await provisional({}, 7000);
      const res = await patch(apiKey, created.id, { confirm: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ amountCents: 7000, provisional: false });
      expect((puts(fic)[0].body as PutBody).data.subject).toBe(`fic-invoicing:${created.id}`);
    });

    it("sends to SDI on confirm when sendToSdi is on", async () => {
      const { fic, apiKey, created } = await provisional({ sendToSdi: true });
      expect(fic.callsTo(/\/e_invoice\/send$/)).toHaveLength(0);
      const json = await (await patch(apiKey, created.id, { amountCents: 9990, confirm: true })).json();
      expect(json.sdi.sentAt).not.toBeNull();
      expect(fic.callsTo(/\/e_invoice\/send$/)).toHaveLength(1);
    });

    it("repeated PATCH with the same amount answers 200 without a second PUT", async () => {
      const { fic, apiKey, created } = await provisional();
      expect((await patch(apiKey, created.id, { amountCents: 9990, confirm: true })).status).toBe(200);
      const again = await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ amountCents: 9990, provisional: false });
      expect(puts(fic)).toHaveLength(1);
    });

    it("different amount on a confirmed invoice: 409 invoice_not_provisional", async () => {
      const { apiKey, created } = await provisional();
      await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      const res = await patch(apiKey, created.id, { amountCents: 9980, confirm: true });
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("invoice_not_provisional");
    });

    it("a non-provisional invoice is not changed", async () => {
      installFicMock();
      const { apiKey } = await createProject();
      const created = await (await post(apiKey, body())).json();
      expect((await patch(apiKey, created.id, { confirm: true })).status).toBe(200);
      const res = await patch(apiKey, created.id, { amountCents: 5000, confirm: true });
      expect((await res.json()).error.code).toBe("invoice_not_provisional");
    });

    it("document already sent to SDI: 409 invoice_locked, invoice stays provisional", async () => {
      const { fic, apiKey, created } = await provisional();
      fic.setDocument(created.ficDocumentId, { ei_status: "sent" });
      const res = await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("invoice_locked");
      expect(puts(fic)).toHaveLength(0);
      expect(await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
        status: "ISSUED",
        provisional: true,
        amountCents: 10000,
      });
    });

    it("FIC error on PUT: 502 fic_error, still provisional with the old amount; a new PATCH succeeds", async () => {
      const { fic, apiKey, created } = await provisional();
      fic.state.failModifyWith = 500;
      const res = await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      expect(res.status).toBe(502);
      expect((await res.json()).error.code).toBe("fic_error");
      expect(await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
        status: "ISSUED",
        provisional: true,
        amountCents: 10000,
        errorMessage: null,
      });
      fic.state.failModifyWith = 0;
      expect((await patch(apiKey, created.id, { amountCents: 9990, confirm: true })).status).toBe(200);
    });

    it("concurrent PATCHes make one PUT", async () => {
      const { fic, apiKey, created } = await provisional();
      const responses = await Promise.all([
        patch(apiKey, created.id, { amountCents: 9990, confirm: true }),
        patch(apiKey, created.id, { amountCents: 9990, confirm: true }),
      ]);
      const statuses = responses.map((r) => r.status).sort();
      expect(statuses[0]).toBe(200);
      expect([200, 409]).toContain(statuses[1]);
      expect(puts(fic)).toHaveLength(1);
      expect(await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
        status: "ISSUED",
        provisional: false,
        amountCents: 9990,
      });
    });

    it("INCLUDED: a new amount over the stamp threshold is confirmed, the stamp declared and recorded", async () => {
      const { fic, apiKey, created } = await provisional({}, 7740);
      const res = await patch(apiKey, created.id, { amountCents: 7750, confirm: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ amountCents: 7750, stampDutyCents: 200, provisional: false });
      expect((puts(fic)[0].body as { data: { stamp_duty: number } }).data.stamp_duty).toBe(2);
    });

    it("CHARGED_TO_CUSTOMER: provisional with a stamp line is refused at creation (422)", async () => {
      installFicMock();
      const { apiKey } = await createProject({ stampDutyMode: "CHARGED_TO_CUSTOMER" });
      const res = await post(apiKey, body({ provisional: true, amountCents: 10000 }));
      expect(res.status).toBe(422);
      expect(await prisma.invoice.count()).toBe(0);
    });

    it("CHARGED_TO_CUSTOMER: a new amount that adds the stamp line is 409 invoice_not_editable, nothing sent", async () => {
      const { fic, apiKey, created } = await provisional({ stampDutyMode: "CHARGED_TO_CUSTOMER" }, 7000);
      const res = await patch(apiKey, created.id, { amountCents: 8000, confirm: true });
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("invoice_not_editable");
      expect(puts(fic)).toHaveLength(0);
    });

    it("confirmed in FIC but not recorded, then sent to SDI: reconciled from FIC with 200", async () => {
      const { fic, apiKey, created } = await provisional();
      fic.setDocument(created.ficDocumentId, {
        subject: `fic-invoicing:${created.id}`,
        ei_status: "sent",
        payments_list: [{ id: 900, amount: 99.9 }],
      });
      const other = await patch(apiKey, created.id, { amountCents: 9980, confirm: true });
      expect((await other.json()).error.code).toBe("invoice_locked");
      const res = await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toMatchObject({ amountCents: 9990, provisional: false });
      expect(json.sdi.sentAt).not.toBeNull();
      expect(puts(fic)).toHaveLength(0);
    });

    it("ORDINARIO Italian customer: the PUT changes the gross price only", async () => {
      const { fic, apiKey, created } = await provisional({ fiscalRegime: "ORDINARIO" }, 12200);
      expect((await patch(apiKey, created.id, { amountCents: 12100, confirm: true })).status).toBe(200);
      const item = (puts(fic)[0].body as PutBody).data.items_list[0];
      expect(item.gross_price).toBe(121);
      expect(item).not.toHaveProperty("net_price");
    });

    it("ORDINARIO Italian customer: gross pricing even when FIC omits use_gross_prices", async () => {
      const { fic, apiKey, created } = await provisional({ fiscalRegime: "ORDINARIO" }, 12200);
      fic.setDocument(created.ficDocumentId, { use_gross_prices: undefined });
      expect((await patch(apiKey, created.id, { amountCents: 12100, confirm: true })).status).toBe(200);
      expect((puts(fic)[0].body as PutBody).data.items_list[0]).not.toHaveProperty("net_price");
    });

    it("dry run: confirms in the database only", async () => {
      const { fic, apiKey, created } = await provisional({ dryRun: true });
      const res = await patch(apiKey, created.id, { amountCents: 9990, confirm: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ amountCents: 9990, provisional: false, dryRun: true });
      expect(puts(fic)).toHaveLength(0);
    });

    it("another project's invoice: 404", async () => {
      const { created } = await provisional();
      const other = await createProject();
      expect((await patch(other.apiKey, created.id, { confirm: true })).status).toBe(404);
    });

    it("validation: confirm missing or amount not positive: 422; invalid JSON: 400", async () => {
      const { apiKey, created } = await provisional();
      expect((await patch(apiKey, created.id, { amountCents: 9990 })).status).toBe(422);
      expect((await patch(apiKey, created.id, { amountCents: 0, confirm: true })).status).toBe(422);
      expect((await patch(apiKey, created.id, "{")).status).toBe(400);
    });
  });

  describe("pdf", () => {
    it("streams the courtesy PDF of an issued invoice", async () => {
      const fic = installFicMock();
      const { apiKey } = await createProject();
      const created = await (await post(apiKey, body())).json();
      const res = await getPdf(apiRequest("/x", { apiKey }), params({ id: created.id }));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/pdf");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      const [preview] = fic.callsTo(/preview_url$/, "GET");
      expect(preview.url.searchParams.get("type")).toBe("courtesy_invoice");
      expect(preview.url.searchParams.get("format")).toBe("pdf");
    });
  });
});

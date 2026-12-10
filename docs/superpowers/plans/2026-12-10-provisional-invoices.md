# Fatture provvisorie (fic-invoicing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un progetto può creare una fattura `provisional`, che non va allo SdI ed è segnata "PROVVISORIA" su FIC, e
poi confermarla, con o senza nuovo importo, via `PATCH /api/v1/invoices/{id}` o dal pannello.

**Architecture:** Un flag `provisional` sulla riga `Invoice`, con lo stato che resta `ISSUED`. La creazione lo
rispetta in `issue()` (oggetto interno e SdI). Una nuova funzione di servizio `confirmProvisionalInvoice` legge il
documento su FIC, ne verifica lo stato, fa il PUT di righe, pagamenti e oggetto interno, poi aggiorna la riga. L'API,
il pannello e l'overview la espongono.

**Tech Stack:** Next.js 16 App Router, TypeScript, Prisma 6 / MySQL, zod, vitest (integrazione con `TEST_DATABASE_URL`
e il mock FIC in `tests/helpers/fic-mock.ts`).

**Spec:** `docs/superpowers/specs/2026-12-10-provisional-invoices-design.md`

## Global Constraints

- **Codici di errore pubblici:** `invoice_not_provisional` (409), `invoice_locked` (409), `conflict` (409),
  `validation_error` (422), `fic_error` (502).
- **Oggetto interno su FIC di una provvisoria:** `PROVVISORIA · fic-invoicing:<invoiceId>`. Dopo la conferma:
  `fic-invoicing:<invoiceId>`. Il separatore è `" · "` (spazio, U+00B7, spazio).
- **Mai allo SdI:** una fattura provvisoria non viene inviata allo SdI, nemmeno con `sendToSdi` acceso. L'invio parte
  alla conferma se `sendToSdi` è acceso.
- **Documento modificabile solo se** `ei_status` è `not_sent` o assente, e `locked` non è true.
- **Righe:** il PATCH supporta solo i documenti con una riga articolo, quindi senza riga bollo `CHARGED_TO_CUSTOMER`.
  Altrimenti risponde `409 conflict`.
- **Bollo:** se con il nuovo importo cambierebbe `stampDutyCents` (soglia €77,47), il PATCH risponde `409 conflict`
  senza toccare FIC.
- **Avviso in overview:** compaiono le fatture `ISSUED` con `provisional = true` e `createdAt` più vecchio di 24 ore.
- **Compatibilità:** `provisional` è opzionale ovunque. I client esistenti non cambiano comportamento.

## Review Focus

1. **PATCH ripetuto** (retry del webhook) su una fattura appena confermata con lo stesso importo: risponde `200`, non
   `409`, e non fa un secondo PUT. Test nel Task 3.
2. **Due PATCH concorrenti** sulla stessa provvisoria: un solo PUT verso FIC. Test nel Task 3, con una presa atomica
   via `updateMany` su `provisional: true`.
3. **Esito incerto alla creazione di una provvisoria:** il retry trova il documento anche se l'oggetto interno ha il
   prefisso "PROVVISORIA", e la riga resta `provisional`. Test nel Task 1.
4. **Errore FIC durante il PUT:** la riga resta provvisoria con l'importo vecchio, la risposta è `502 fic_error`, e si
   può ritentare. Test nel Task 3.
5. **PATCH su una fattura di un altro progetto:** `404`. Test nel Task 3.

---

### Task 1: Flag `provisional` alla creazione

**Files:**
- Create: `prisma/migrations/20261210000000_provisional_invoices/migration.sql`
- Modify: `prisma/schema.prisma` (model `Invoice`)
- Modify: `src/lib/invoices/schema.ts` (`createInvoiceSchema`)
- Modify: `src/lib/invoices/serialize.ts` (`InvoiceDto`, `INVOICE_DTO_SELECT`, `toInvoiceDto`)
- Modify: `src/lib/invoices/service.ts` (`createInvoice`, `issue`, `withMarker`, `resolveUnknownOutcome`)
- Modify: `src/lib/fic/client.ts` (`findIssuedDocumentBySubject`)
- Test: `tests/integration/api.test.ts` (describe `create`)
- Also commit: `docs/superpowers/specs/2026-12-10-provisional-invoices-design.md` e questo piano

**Interfaces:**
- Produces:
  - `Invoice.provisional: boolean`, che è anche `InvoiceDto.provisional`;
  - `invoiceMarker(id)` invariato;
  - `provisionalMarker(id: string): string`, che restituisce `PROVVISORIA · ${invoiceMarker(id)}`, esportata da
    `service.ts`;
  - `findIssuedDocumentBySubject(token, companyId, subject, pages?, alsoMatch?: string[])`, che accetta più oggetti
    interni validi.

- [ ] **Step 1: Write the failing tests** in `describe("create")`
  - `"provisional: created and marked PROVVISORIA in FIC, never sent to SDI even with sendToSdi"`:
    - `createProject({ sendToSdi: true })`, poi POST con `provisional: true`;
    - attese: `201`, `json.provisional === true`, `json.sdi.sentAt === null`,
      `fic.callsTo(/\/e_invoice\/send$/)` di lunghezza 0;
    - il body della POST a `/issued_documents` ha `data.subject === "PROVVISORIA · fic-invoicing:" + json.id`.
  - `"not provisional by default"`: POST senza campo, `json.provisional === false`, subject `fic-invoicing:<id>`.
  - `"provisional must be a boolean"`: `provisional: "yes"` dà `422 validation_error`.
  - `"unknown outcome on a provisional invoice: retry finds the PROVVISORIA document and keeps the flag"`:
    - `installFicMock({ createSavesThenFails: 504 })`, POST provisional, attesa `502`;
    - poi retry: `200`, `status === "ISSUED"`, `provisional === true`, nessuna seconda POST di creazione.
- [ ] **Step 2: Run them and see them fail.**
  Run: `npx vitest run tests/integration/api.test.ts -t "provisional"`. Expected: FAIL.
- [ ] **Step 3: Migration and schema.**
  - SQL: `ALTER TABLE \`invoices\` ADD COLUMN \`provisional\` BOOLEAN NOT NULL DEFAULT false;`
  - Schema: `provisional Boolean @default(false)`, con il commento `/// Created with the amount still to be confirmed:
    never sent to SDI, marked PROVVISORIA in FIC.`
  - Poi `npx prisma generate`.
- [ ] **Step 4: Implement.**
  - Schema zod: `provisional: z.boolean().optional()`.
  - `createInvoice` salva `provisional: input.provisional === true`.
  - In `issue()`:
    - l'oggetto interno è `provisionalMarker` se `invoice.provisional`, altrimenti `invoiceMarker`
      (`withMarker(built, invoice.id, invoice.provisional)`);
    - l'invio allo SdI parte solo se `issuer.sendToSdi && documentId && !invoice.provisional`.
  - `resolveUnknownOutcome` passa `[provisionalMarker(invoice.id)]` come `alsoMatch`.
  - In `findIssuedDocumentBySubject` il match diventa `d.subject === subject || alsoMatch.includes(d.subject)`.
  - DTO: aggiungi `provisional` al tipo, alla select e al mapping.
- [ ] **Step 5: Run the whole suite.**
  Run: `npm run typecheck && npx vitest run`. Expected: PASS, i test esistenti compresi.
- [ ] **Step 6: Commit.**
  `git add prisma src tests docs/superpowers` e
  `git commit -m "feat(invoices): provisional invoices, never sent to SDI and marked in FIC"`.

### Task 2: Lettura e modifica di un documento su FIC

**Files:**
- Modify: `src/lib/fic/client.ts`
- Modify: `tests/helpers/fic-mock.ts`
- Test: `tests/integration/api.test.ts` (copertura indiretta nel Task 3). Qui basta che il mock regga.

**Interfaces:**
- Produces:
  - `getIssuedDocument(token: string, companyId: number, documentId: number): Promise<FicDocumentForEdit>` (GET
    `/c/{cid}/issued_documents/{id}?fieldset=detailed`);
  - `FicDocumentForEdit`:
    `{ id: number; subject: string; eiStatus: string | null; locked: boolean; items: Array<Record<string, unknown> & { net_price: number; gross_price?: number }>; payments: Array<Record<string, unknown> & { amount: number }>; raw: Record<string, unknown> }`;
  - `modifyIssuedDocument(token: string, companyId: number, documentId: number, data: Record<string, unknown>): Promise<void>`
    (PUT `/c/{cid}/issued_documents/{id}` con body `{ data }`).
- Mock:
  - il GET restituisce il documento salvato, con `items_list`, `payments_list`, `subject`, `ei_status` (default
    `"not_sent"`) e `locked` (default false). Questo richiede di salvare in `state.saved` anche `items_list` e
    `payments_list` della POST;
  - il PUT unisce `data` al documento salvato;
  - nuovi controlli: `fic.setDocument(id, patch)` per forzare `ei_status`/`locked` nei test, e l'opzione
    `failModifyWith?: number`.

- [ ] **Step 1: Implement** le due funzioni nel client, sullo stile di `deleteIssuedDocument` (`ficRequest`), e le
  rotte GET/PUT nel mock.
- [ ] **Step 2: Run.** `npm run typecheck && npx vitest run tests/integration/api.test.ts`. Expected: PASS (nessuna
  regressione del mock).
- [ ] **Step 3: Commit.** `git commit -m "feat(fic): read and modify an issued document"`.

### Task 3: Conferma di una fattura provvisoria (servizio + `PATCH /api/v1/invoices/{id}`)

**Files:**
- Modify: `src/lib/invoices/service.ts`
- Modify: `src/lib/invoices/schema.ts`
- Modify: `src/app/api/v1/invoices/[id]/route.ts` (aggiunge `PATCH`)
- Test: `tests/integration/api.test.ts` (nuovo `describe("confirm")`)

**Interfaces:**
- Consumes: `getIssuedDocument`, `modifyIssuedDocument` (Task 2); `provisionalMarker`, `invoiceMarker` (Task 1).
- Produces:
  - `confirmInvoiceSchema = z.object({ amountCents: z.number().int().positive().max(100_000_000).optional(), confirm: z.literal(true) })`;
  - `confirmProvisionalInvoice(project: ProjectWithCompany, id: string, input: { amountCents?: number }): Promise<Invoice>`;
  - `confirmProvisional(issuer: Issuer, invoice: Invoice, amountCents?: number): Promise<Invoice>`, il nucleo, usato
    anche dal pannello (Task 4) tramite `confirmProvisionalById(id, scope, amountCents?)` in
    `src/lib/admin/invoices.ts`.

**Algoritmo di `confirmProvisional`** (ordine vincolante):
1. Se `!invoice.provisional`: se `amountCents` manca o è uguale a `invoice.amountCents`, restituisce la riga così com'è
   (200). Altrimenti `409 invoice_not_provisional`.
2. Se `invoice.status !== "ISSUED"`: `409 conflict`.
3. `target = amountCents ?? invoice.amountCents`. Ricalcola il bollo con `splitStampDuty` sulla config risolta del
   progetto. Se `stampDutyCents` è diverso da `invoice.stampDutyCents` o `stampLineCents > 0`: `409 conflict` ("the new
   amount changes the stamp duty: correct it in Fatture in Cloud").
4. Presa atomica:
   `updateMany({ where: { id, provisional: true, status: "ISSUED" }, data: { status: "PENDING", errorMessage: "confirming:" } })`.
   Se `count !== 1`, rilegge la riga e torna al passo 1.
   - `recoverStalePending` deve riportare `confirming:` a `ISSUED`, come fa con `deleting:`;
   - `toInvoiceDto` nasconde `confirming:` come nasconde `deleting:`.
5. Dry run o `ficDocumentId` null: salta FIC.
6. Altrimenti:
   - `getIssuedDocument`. Se `eiStatus` non è null né `"not_sent"`, o se `locked`: ripristina `ISSUED` e rispondi
     `409 invoice_locked`;
   - se `items.length !== 1`: ripristina e rispondi `409 conflict`;
   - `modifyIssuedDocument` con:
     - `items_list` = la riga con `net_price = gross_price = target/100`;
     - `payments_list` = i pagamenti con `amount = target/100` (uno solo, altrimenti `409 conflict`);
     - `subject = invoiceMarker(id)`.
   - Un errore FIC (`FicHttpError` o rete) ripristina `ISSUED`, lascia `provisional` e risponde
     `502 fic_error` con il messaggio.
7. Aggiorna la riga:
   `{ status: "ISSUED", errorMessage: null, provisional: false, amountCents: target }`.
8. Se `sendToSdi` del progetto è acceso e c'è il documento, invia allo SdI come in `issue()`, salvando
   `sdiSentAt`/`sdiError`. Un errore non fa fallire la conferma, va in `sdiError`.

- [ ] **Step 1: Write the failing tests** in `describe("confirm")`. Ognuno crea prima una provvisoria via POST.
  - `"changes the amount in FIC and confirms"`:
    - PATCH `{ amountCents: 9950, confirm: true }`: `200`, `amountCents === 9950`, `provisional === false`;
    - il body PUT ha `data.items_list[0].net_price === 99.5`, `data.payments_list[0].amount === 99.5` e
      `data.subject === "fic-invoicing:" + id`.
  - `"confirms without amount: PUT only clears the marker"`: PATCH `{ confirm: true }`, importo invariato e
    `provisional === false`.
  - `"sends to SDI on confirm when sendToSdi is on"`: una chiamata a `/e_invoice/send` dopo il PATCH e nessuna prima.
  - `"repeated PATCH with the same amount answers 200 without a second PUT"`: due PATCH uguali, una sola chiamata PUT.
  - `"different amount on a confirmed invoice: 409 invoice_not_provisional"`.
  - `"document already sent to SDI: 409 invoice_locked, invoice stays provisional"`: usa
    `fic.setDocument(docId, { ei_status: "sent" })`.
  - `"FIC error on PUT: 502 fic_error, still provisional with the old amount; a new PATCH succeeds"`: usa
    `failModifyWith: 500`, poi lo azzera.
  - `"concurrent PATCHes make one PUT"`:
    - `Promise.all` di due PATCH con lo stesso importo;
    - attese: una sola chiamata PUT, almeno una risposta `200`, l'altra `200` oppure `409 conflict` (ha trovato la riga
      in conferma);
    - alla fine la riga è confermata.
  - `"stamp duty would change: 409 conflict, nothing sent to FIC"`:
    - progetto FORFETTARIO con bollo `INCLUDED`, provvisoria da 7000;
    - PATCH a 8000: `409`, nessun PUT.
  - `"dry run: confirms in the database only"`.
  - `"another project's invoice: 404"`.
  - `"validation: confirm missing or amount not positive: 422"`.
- [ ] **Step 2: Run them and see them fail.**
  Run: `npx vitest run tests/integration/api.test.ts -t "confirm"`. Expected: FAIL.
- [ ] **Step 3: Implement** il servizio secondo l'algoritmo sopra e il `PATCH` nella route, sullo stile del POST: JSON
  non valido dà `400 invalid_json`, zod dà `422`, la risposta è `toInvoiceDto` con `200`.
- [ ] **Step 4: Run.** `npm run typecheck && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(api): PATCH /api/v1/invoices/{id} confirms a provisional invoice"`.

### Task 4: Pannello, overview e MCP

**Files:**
- Modify: `src/lib/admin/invoices.ts` (`confirmProvisionalById`)
- Modify: `src/app/admin/actions.ts` (`confirmProvisionalInvoiceAction(projectId: string, invoiceId: string, formData: FormData)`)
- Modify: `src/lib/mcp/parity.ts` (classifica la nuova azione come panel-only, sullo stile delle altre senza tool)
- Modify: `src/components/invoice-table.tsx` (`InvoiceRow.provisional`, `INVOICE_ROW_SELECT`, `toInvoiceRow`)
- Modify: `src/components/invoice-actions.tsx` (azione "Confirm amount")
- Modify: `src/components/badges.tsx` o dove si rende lo stato (etichetta "Provisional")
- Modify: `src/lib/admin/overview.ts` (`staleProvisionalInvoices: number`)
- Modify: `src/app/admin/(panel)/page.tsx` (avviso per progetto)
- Modify: `src/lib/mcp/tools/overview.ts` (descrizione di `get_overview`)
- Test: `tests/integration/admin-services-invoices.test.ts`, `tests/unit/mcp-parity.test.ts`

**Interfaces:**
- Consumes: `confirmProvisional` (Task 3).
- Produces: `Overview.staleProvisionalInvoices`, cioè il conteggio di `ISSUED`, `provisional = true` e
  `createdAt < now - 24h`.

- [ ] **Step 1: Write the failing tests.**
  - `confirmProvisionalById` con importo diverso: la riga è confermata e il PUT è fatto.
  - `getOverview().staleProvisionalInvoices`:
    - vale `1` con una provvisoria di 25 ore (imposta `createdAt` via prisma);
    - vale `0` con una provvisoria di 1 ora o con una confermata.
  - Il parity test passa con la nuova azione classificata.
- [ ] **Step 2: Run them and see them fail.**
  Run: `npx vitest run tests/integration/admin-services-invoices.test.ts tests/unit/mcp-parity.test.ts`.
- [ ] **Step 3: Implement.**
  - L'azione segue il modello di `confirmNotInFicAction`:
    - `amountEuros` dal form, convertito in centesimi con arrotondamento;
    - notice `amount_confirmed`, oppure `retry_error:<code>:<message>`;
    - redirect con `invoicesReturnPath`.
  - In `InvoiceActions`, per `inv.provisional && inv.status === "ISSUED"` e solo per progetti (non Apple):
    - un `<details className="confirm">` con il riassunto "Confirm amount";
    - dentro, il testo "Provisional: the amount may still change. Confirm it as is, or correct it. Fatture in Cloud is
      updated and the PROVVISORIA mark is removed.";
    - un input `amountEuros` (number, step 0.01, precompilato con `amountCents/100`) e il pulsante "Confirm".
  - Etichetta "Provisional" accanto allo stato nella tabella.
  - Home admin: per ogni progetto con provvisorie oltre 24 ore, una riga di avviso come per le fallite, con link a
    `/admin/invoices?project=<id>`.
  - Descrizione di `get_overview`: aggiungi "provisional invoices waiting for their amount for more than 24 hours".
- [ ] **Step 4: Run.** `npm run typecheck && npm run lint && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(admin): provisional label, confirm amount action, overview warning"`.

### Task 5: Documentazione dell'API

**Files:**
- Modify: `openapi.yaml`:
  - `provisional` nello schema di creazione e nello schema Invoice;
  - `patch` su `/api/v1/invoices/{id}`, con i codici di errore di Global Constraints.
- Modify: `src/lib/api-guide.ts`:
  - una sezione "Provisional invoices": quando usarle, cosa succede su FIC e SdI, come confermarle;
  - una riga nella tabella degli endpoint;
  - una riga nella checklist: "If your amount is not final yet, create with `provisional: true` and confirm with
    PATCH".
- Modify: `README.md`, nella sezione API se elenca gli endpoint.
- Modify: `docs/TODO.md`, una voce "Fatto" con data 2026-12-10.

- [ ] **Step 1: Write** le modifiche.
- [ ] **Step 2: Run.** `npx vitest run tests/unit` (eventuali test sulla guida o sull'openapi). Expected: PASS.
- [ ] **Step 3: Commit.** `git commit -m "docs(api): provisional invoices and PATCH confirm"`.

## Rilascio (dopo il merge, con conferma dell'utente)

1. Deploy sul VPS con `deploy.sh`, che esegue `prisma migrate deploy`.
2. Verifica: `get_overview` risponde, e `test_invoice` su MythicVoices passa.
3. Poi tocca a MythicVoices: il suo piano lo scrive la sessione di quel repo, con il contratto API di questo piano.

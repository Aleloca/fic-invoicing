# MCP server and Claude Code plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose everything the admin panel does as tools of a remote MCP server served by the instance, protected by an in-instance OAuth 2.1 authorization server (password + fresh second factor), and ship a Claude Code plugin (MCP config + skills) that includes a guided invoicing setup.

**Architecture:** Panel logic moves out of the server actions into typed services under `src/lib/admin/`; server actions and MCP tools both call them. A small OAuth authorization server (`src/lib/oauth/`, routes under `/.well-known/*` and `/oauth/*`) issues opaque, hashed, audience-bound tokens; `/api/mcp` is a stateless Streamable HTTP MCP endpoint that checks them. The plugin lives in `plugin/` with a marketplace file at the repo root.

**Tech Stack:** Next.js 16 App Router, TypeScript, Prisma 6 / MySQL 8, zod 4, Vitest 5, `@modelcontextprotocol/sdk` (1.32.x at time of writing).

**Spec:** `docs/superpowers/specs/2026-11-28-mcp-plugin-design.md`

## Global Constraints

- Panel behaviour must not change: every existing test in `tests/` keeps passing after each task (`npm test` with `TEST_DATABASE_URL` set).
- Errors from services are `ApiError` (`src/lib/errors.ts`), with existing codes; add codes only if listed in a task.
- Issuer = `env.publicBaseUrl()`; MCP resource (canonical URI) = `${env.publicBaseUrl()}/api/mcp`; scope = `admin` (only one).
- Access token TTL **1 hour**; refresh tokens **rotating**; grant expires after **30 days without use**; authorization code TTL **60 s**, single use; fresh sign-in marker TTL **5 minutes**.
- PKCE: only `S256`. Token endpoint auth: `none` (public clients).
- Loopback redirect URIs (`http://localhost` / `http://127.0.0.1`) match on scheme+host+path, any port; others match exactly.
- CIMD fetch: https only, no private/loopback/link-local IPs, 5 s timeout, 64 KB max, no cross-host redirects, cache ≤ 24 h.
- A grant is invalid when its `sessionVersion` differs from `sessionVersion()` or its `passwordMac` differs from `hmac(SESSION_SECRET, "oauth-password", ADMIN_PASSWORD)`.
- OAuth authorize refuses (error page, no redirect) when `factorState().enabled` is false.
- Tools that confirm: `_meta: { "anthropic/requiresUserInteraction": true }` and `annotations.destructiveHint: true`. Read tools: `annotations.readOnlyHint: true`.
- Tools never return an API key except `create_project` and `rotate_api_key` (plaintext once).
- New routes must be plain `.ts`/`.tsx` (not `*.site.tsx`) so the GitHub Pages build is unaffected; `SITE_BUILD=github npx next build` must still succeed.
- English for code, UI copy and docs (as the rest of the repo). Panel tone per `PRODUCT.md` / `DESIGN.md`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Already signed in to the panel when Claude asks to connect** → the consent page must still demand password + second factor (fresh marker), not accept the 12-hour session. Test in Task 5.
2. **Refresh token replayed after rotation** (e.g. two Claude Code windows refreshing at once) → the whole grant is revoked and both get `invalid_grant`; the user reconnects. Test in Task 6.
3. **Claude Code sends no `resource` parameter** → flow still works and the token is bound to the MCP resource anyway; a `resource` for another URI is refused. Test in Task 6.
4. **`PUBLIC_BASE_URL` with a trailing slash or behind a proxy** → metadata, `WWW-Authenticate` and the token audience all use the normalized `env.publicBaseUrl()`, never `request.url`. Test in Task 7.
5. **Partial MCP updates** (`update_project` with only `numeration`) → only that field changes; other overrides and statements stay as they are (the panel sends everything, MCP sends a subset). Test in Task 1.

---

### Task 1: Admin services — projects, FIC accounts, companies

Move the logic of these server actions into services; actions become thin wrappers.

**Files:**
- Create: `src/lib/admin/schemas.ts`, `src/lib/admin/projects.ts`, `src/lib/admin/fic-accounts.ts`, `src/lib/admin/companies.ts`
- Modify: `src/app/admin/actions.ts` (`createProjectAction`, `rotateApiKeyAction`, `connectAccountAction`, `reconnectAccountAction`, `disconnectAccountAction`, `removeAccountAction`, `renameAccountAction`, `removeCompanyAction`, `selectCompanyAction`, `updateCompanyAction`, `updateProjectAction`)
- Modify: pages that query projects/companies/accounts directly only if a service below replaces the same query (optional; do not change their output)
- Test: `tests/integration/admin-services.test.ts`

**Interfaces:**
- Produces (`schemas.ts`, typed values, no FormData strings):
  - `companySettingsSchema` — zod object: `fiscalRegime: enum FISCAL_REGIMES`, `vatTypeId|nonTaxableVatTypeId|paymentAccountId|paymentMethodId|stampDutyVatTypeId: positive int | null`, `numeration: string ≤20 | null`, `itemCode: string ≤50 | null`, `eiPaymentMethod: /^MP\d{2}$/`, `stampDutyMode: enum STAMP_DUTY_MODES`, `sendToSdi: boolean`, `fiscalStatements: Partial<Record<CustomerCategory, string ≤2000>> | null`. Export `type CompanySettings = z.infer<...>`.
  - `projectOverridesSchema` — every `OverridableKey` with the same value types as above, each `| null` (null = inherit); `numeration`/`itemCode` accept `""` (explicit empty). Export `type ProjectOverrides`.
  - `projectUpdateSchema` — `{ name?: string 1..100; active?: boolean; overrides?: Partial<ProjectOverrides>; fiscalStatements?: Partial<Record<CustomerCategory,string>> | null }`. Export `type ProjectUpdate`.
- Produces (`projects.ts`):
  - `listProjects(): Promise<ProjectSummary[]>` — `ProjectSummary = { id, name, slug, active, dryRun, apiKeyPrefix, companyId, companyName: string|null, connectionState: ConnectionState, missing: string[] }`
  - `getProjectDetail(id: string): Promise<ProjectDetail>` — `ProjectSummary & { config: ResolvedConfig; custom: OverridableKey[]; fiscalStatements: unknown; createdAt: string }`; throws `ApiError(404,"not_found")`
  - `createProject(input: { name: string; slug?: string; companyId?: string | null }): Promise<{ project: ProjectSummary; apiKey: string }>` — `ApiError(422,"validation_error")`, `ApiError(409,"conflict", 'Slug "x" is already in use.')`
  - `updateProject(id: string, input: ProjectUpdate): Promise<ProjectDetail>` — **partial**: only keys present change
  - `setProjectDryRun(id: string, dryRun: boolean): Promise<ProjectDetail>`
  - `rotateApiKey(id: string): Promise<{ project: ProjectSummary; apiKey: string }>`
  - `selectProjectCompany(id: string, ref: { companyId: string } | { accountId: string; ficCompanyId: number }): Promise<ProjectDetail>`
- Produces (`fic-accounts.ts`):
  - `listFicAccounts(): Promise<FicAccountSummary[]>` — `{ id, label, status: "connected"|"disconnected"|"reconnect_required", lastError: string|null, companies: { id, name, ficCompanyId, projects: number }[] }`
  - `listAvailableCompanies(accountId: string): Promise<{ ficCompanyId: number; name: string; companyId: string | null }[]>`
  - `ficConnectUrl(opts: { projectId?: string; accountId?: string }): Promise<string>` (wraps `buildAuthorizeUrl(createOAuthState(...))`)
  - `renameFicAccount(id: string, label: string): Promise<void>`, `disconnectFicAccount(id: string): Promise<void>`, `removeFicAccount(id: string): Promise<void>` (`ApiError(409,"conflict","account_in_use")`)
- Produces (`companies.ts`):
  - `getCompanyDetail(id: string): Promise<{ id, name, accountId, accountLabel, settings: CompanySettings, projects: { id, name }[] }>`
  - `updateCompany(id: string, input: Partial<CompanySettings>): Promise<...same as getCompanyDetail>` — partial
  - `removeCompany(id: string): Promise<void>` (`ApiError(409,"conflict","company_in_use")`)
  - `getFicOptions(companyId: string): Promise<Lookups>` (wraps `loadLookups`)

- [ ] **Step 1: Write the failing tests** in `tests/integration/admin-services.test.ts` (use `createAccount`/`createProject` helpers, `installFicMock`):
  - `createProject` returns `apiKey` starting with `fici_` and `project.dryRun === true`; same slug twice → `ApiError` code `conflict`.
  - `updateProject(id, { overrides: { numeration: "/B" } })` on a project with custom `vatTypeId: 5` and a custom statement → numeration `/B`, `vatTypeId` still 5, statement unchanged (Review Focus 5).
  - `updateProject(id, { overrides: { vatTypeId: null } })` → `custom` no longer contains `vatTypeId`.
  - `updateCompany(id, { numeration: "/A" })` leaves `fiscalRegime` and `sendToSdi` unchanged.
  - `removeFicAccount` on an account whose company has a project → `ApiError` code `conflict`, message `account_in_use`.
  - `rotateApiKey` returns a new key; the old key hash no longer matches the project.
- [ ] **Step 2: Run** `npx vitest run tests/integration/admin-services.test.ts` — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement the services** with the logic currently in the actions (same validation messages). Then rewrite each listed action to: parse `FormData` into the typed input (`""` → `null` for ids/optional text, `"on"` → `true`, `custom_<key>` unticked → `null`), call the service, `revalidatePath`, and map `ApiError` to the same `redirect(...?error=...)` / `{ error }` it returns today. `updateProjectAction` calls `updateProject` (full input) and `setProjectDryRun(formData.get("dryRun") === "on")`.
- [ ] **Step 4: Run** `npx vitest run` — Expected: new tests PASS and all existing tests PASS. Then `npm run lint && npm run typecheck`.
- [ ] **Step 5: Commit** `refactor(admin): move project, account and company logic into services`

### Task 2: Admin services — invoices, Apple, overview

**Files:**
- Create: `src/lib/admin/invoices.ts`, `src/lib/admin/apple.ts`, `src/lib/admin/overview.ts`
- Modify: `src/app/admin/actions.ts` (invoice and Apple actions), `src/app/admin/(panel)/invoices/page.tsx` and `src/app/admin/(panel)/projects/[id]/invoices/page.tsx` (use `listInvoices`)
- Test: `tests/integration/admin-services-invoices.test.ts`

**Interfaces:**
- Consumes: Task 1 services; `retryInvoice`, `retryAppleInvoice`, `deleteInvoice`, `deleteAppleInvoice`, `confirmNotInFic`, `issueAppStoreInvoice`, `createInvoice`, `isDeletable` from `src/lib/invoices/service.ts`; `checkAccount`, `discoverProducts`, `suggestStartPeriod`, `syncApps`, `productsWithProjects`, `groupReport`.
- Produces (`invoices.ts`):
  - `type InvoiceFilter = { projectId?: string; appleAccountId?: string; status?: InvoiceStatus; from?: string /*YYYY-MM-DD*/; to?: string; page?: number }`
  - `listInvoices(filter: InvoiceFilter): Promise<{ invoices: (InvoiceDto & { projectName: string|null; appleAccountLabel: string|null; deletable: boolean })[]; counts: Record<InvoiceStatus, number>; live: { count: number; amountCents: number; stampDutyCents: number }; page: number; pageCount: number }>` — same semantics as the current page (no status = all but DELETED; Rome-midnight period bounds; `PAGE_SIZE` unchanged)
  - `getInvoice(id: string): Promise<InvoiceDto & { projectId: string|null; appleAccountId: string|null; deletable: boolean }>`
  - `retryInvoiceById(id: string): Promise<InvoiceDto>`, `deleteInvoiceById(id: string): Promise<InvoiceDto>`, `confirmNotInFicById(id: string): Promise<InvoiceDto>` — resolve the owner (project or Apple account) then call the existing service function
  - `sendTestInvoice(projectId: string, input: { category: CustomerCategory; amountCents?: number; description?: string; customer?: Record<string, unknown> }): Promise<InvoiceDto>` — calls `createInvoice` with `dryRun: true` and `idempotencyKey: "mcp-test-" + randomToken(12)`; default sample customer per category (builder chooses realistic fake data that passes `src/lib/fiscal/validators.ts`); default `amountCents: 1000`, `description: "Test invoice"`
- Produces (`apple.ts`):
  - `listAppleAccounts(): Promise<AppleAccountSummary[]>` — `{ id, label, companyId, companyName, dryRun, nextPeriod, lastError, reportsReady: number }`
  - `getAppleAccountDetail(id: string)` — summary + settings (all fields of `appleSchema` except the key; `hasPrivateKey: true`), apps (with projectId, invoiceItemName, invoiceDescription), products (with projectId), reports (`id, period, status, invoiceId`, and for READY reports the groups from `groupReport` with `key`, `projectName`, `appName`, `itemName`)
  - `appleAccountInputSchema` — zod, typed version of `appleSchema` plus `privateKey?: string` (must contain `PRIVATE KEY`), `customer` nested object, `startPeriod?: string /^\d{4}-\d{2}$/`
  - `saveAppleAccount(id: string | null, input: AppleAccountInput & { dryRun?: boolean }): Promise<AppleAccountSummary>` — same credential test and start-period logic as today; new account requires `privateKey`; `dryRun` defaults to `true` on create and is left unchanged on update when omitted
  - `setAppleAccountDryRun(id: string, dryRun: boolean): Promise<AppleAccountSummary>`
  - `checkAppleAccount(id: string): Promise<{ found: string[] }>`, `discoverAppleProducts(id: string): Promise<void>`
  - `assignAppleProducts(id: string, input: { apps?: { appId: string; projectId?: string | null; invoiceItemName?: string | null; invoiceDescription?: string | null }[]; products?: { productId: string; projectId: string | null }[] }): Promise<void>` — only listed rows change; unknown projectId → `ApiError(422)`
  - `issueAppleInvoice(accountId: string, reportId: string, input: { amounts: Record<string /*group key*/, number /*cents > 0*/>; date: string /*YYYY-MM-DD*/; transactionId?: string | null }): Promise<InvoiceDto>`
  - `setAppleReportDismissed(accountId: string, reportId: string, dismissed: boolean): Promise<void>`, `removeAppleAccount(id: string): Promise<void>`
  - `appleKeyUploadLink(accountId: string | null): string` — `${publicBaseUrl}/admin/apple/new` or `/admin/apple/<id>`
- Produces (`overview.ts`): `getOverview(): Promise<{ version: string; projects: ProjectSummary[]; ficAccounts: FicAccountSummary[]; failedInvoices: number; appleReportsReady: number; secondFactorEnabled: boolean }>` — `version` from `package.json`

- [ ] **Step 1: Write the failing tests**: `listInvoices({ status: undefined })` excludes DELETED; `listInvoices({ from, to })` uses the same bounds as the page (an invoice at 23:30 Rome time on `to` is included); `sendTestInvoice` on a live project creates a row with `dryRun: true` and key prefix `mcp-test-` and calls only the FIC totals endpoint (assert via fic-mock that no create call happened); `issueAppleInvoice` with a missing group amount → `ApiError` 422; `saveAppleAccount(null, …)` without `privateKey` → `ApiError` 422; `getOverview().version` equals `package.json` version.
- [ ] **Step 2: Run** `npx vitest run tests/integration/admin-services-invoices.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**, then make the invoice and Apple actions and the two invoices pages call the services (`euroCents` parsing stays in the action; the service takes cents).
- [ ] **Step 4: Run** `npx vitest run && npm run lint && npm run typecheck` — Expected: all PASS.
- [ ] **Step 5: Commit** `refactor(admin): invoice, Apple and overview services`

### Task 3: OAuth data model and token core

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261128000000_mcp_oauth/migration.sql` (via `npx prisma migrate dev --name mcp_oauth --create-only`, then rename folder to this timestamp if needed)
- Create: `src/lib/oauth/config.ts`, `src/lib/oauth/pkce.ts`, `src/lib/oauth/redirect-uri.ts`, `src/lib/oauth/grants.ts`
- Modify: `tests/helpers/db.ts` (`resetDb` deletes the new tables first)
- Test: `tests/unit/oauth-core.test.ts`, `tests/integration/oauth-grants.test.ts`

**Interfaces:**
- Prisma models (table names in `@@map`):
  - `OAuthClient` (`oauth_clients`): `id cuid`, `clientId String @unique @db.VarChar(512)`, `kind OAuthClientKind (CIMD|DCR)`, `clientName String`, `redirectUris Json`, `fetchedAt DateTime?`, `cacheUntil DateTime?`, `createdAt`
  - `OAuthCode` (`oauth_codes`): `id`, `codeHash Char(64) @unique`, `clientId VarChar(512)`, `clientName`, `redirectUri Text`, `codeChallenge String`, `expiresAt`, `usedAt DateTime?`, `grantId String?`
  - `OAuthGrant` (`oauth_grants`): `id`, `clientId VarChar(512)`, `clientName`, `sessionVersion Int`, `passwordMac String`, `createdAt`, `lastUsedAt DateTime?`, `lastIp String?`, `expiresAt DateTime` (sliding), `revokedAt DateTime?`
  - `OAuthToken` (`oauth_tokens`): `id`, `grantId` (relation, cascade delete), `kind OAuthTokenKind (ACCESS|REFRESH)`, `tokenHash Char(64) @unique`, `expiresAt`, `rotatedAt DateTime?`, `createdAt`; `@@index([grantId])`
- Produces (`config.ts`): `issuer(): string`, `mcpResource(): string`, `OAUTH_SCOPE = "admin"`, TTL constants `ACCESS_TTL_S = 3600`, `GRANT_IDLE_TTL_S = 30*86400`, `CODE_TTL_S = 60`, `passwordMac(): string` (= `hmac(env.sessionSecret(), "oauth-password", env.adminPassword())`)
- Produces (`pkce.ts`): `verifyS256(verifier: string, challenge: string): boolean` (verifier must match `/^[A-Za-z0-9._~-]{43,128}$/`)
- Produces (`redirect-uri.ts`): `matchRedirectUri(registered: string[], requested: string): boolean`; `isAllowedRedirectUri(uri: string): boolean` (loopback http or https)
- Produces (`grants.ts`):
  - `issueCode(input: { clientId: string; clientName: string; redirectUri: string; codeChallenge: string }): Promise<string>` (plaintext code)
  - `exchangeCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string; ip: string | null }): Promise<TokenSet>` — `TokenSet = { access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope: "admin" }`; reused code → revoke grant created from it, throw `OAuthError("invalid_grant")`
  - `refreshTokens(input: { refreshToken: string; clientId: string; ip: string | null }): Promise<TokenSet>` — rotates; reuse of a rotated token → revoke grant, `invalid_grant`
  - `verifyAccessToken(token: string): Promise<{ grantId: string } | null>` — checks expiry, grant not revoked/expired, `sessionVersion` and `passwordMac` current; updates `lastUsedAt` at most once a minute
  - `revokeToken(token: string): Promise<void>` (revokes its grant)
  - `listGrants(): Promise<{ id, clientName, clientId, createdAt, lastUsedAt, lastIp }[]>` (active only), `revokeGrant(id: string): Promise<void>`, `revokeAllGrants(): Promise<void>`
  - `class OAuthError extends Error { constructor(public code: "invalid_request"|"invalid_client"|"invalid_grant"|"unsupported_grant_type"|"invalid_target"|"access_denied", message?: string) }`

- [ ] **Step 1: Write the failing unit tests**: `verifyS256` with RFC 7636 appendix B vector (`dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` → `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`) true, wrong verifier false, 42-char verifier false; `matchRedirectUri(["http://localhost:1234/callback"], "http://localhost:55555/callback")` true, `"http://127.0.0.1:5/callback"` against `["http://localhost/callback"]` false (host differs), `"https://a.example/cb?x=1"` against `["https://a.example/cb"]` false, `"http://localhost:1/other"` false.
- [ ] **Step 2: Write the failing integration tests**: issue → exchange → `verifyAccessToken` ok; exchange twice → second throws `invalid_grant` and the first access token is no longer valid; wrong verifier → `invalid_grant`; expired code (fake timers +61 s) → `invalid_grant`; refresh rotates (old refresh then fails and revokes grant: new access token invalid — Review Focus 2); `bumpSessionVersion()` → token invalid; changing `process.env.ADMIN_PASSWORD` → token invalid; grant idle > 30 days → invalid; `revokeAllGrants` → invalid.
- [ ] **Step 3: Run** `npx vitest run tests/unit/oauth-core.test.ts tests/integration/oauth-grants.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** schema, migration, modules. Tokens and codes: `randomToken(32)`, stored as `sha256Hex`. Refresh: mark old `rotatedAt`, create new; extend grant `expiresAt = now + 30 d`.
- [ ] **Step 5: Run** `npx vitest run && npm run typecheck` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(oauth): data model, PKCE, redirect matching and grants`

### Task 4: OAuth clients — CIMD and DCR

**Files:**
- Create: `src/lib/oauth/cimd.ts`, `src/lib/oauth/clients.ts`, `src/app/oauth/register/route.ts`
- Test: `tests/unit/oauth-cimd.test.ts`, `tests/integration/oauth-clients.test.ts`

**Interfaces:**
- Produces (`cimd.ts`): `fetchClientMetadata(clientIdUrl: string, deps?: { lookup?: (host: string) => Promise<string[]>; fetch?: typeof fetch }): Promise<{ client_id: string; client_name: string; redirect_uris: string[] }>` — throws `OAuthError("invalid_client")` on any rule from Global Constraints; `isCimdClientId(id: string): boolean` (https URL with non-root path)
- Produces (`clients.ts`): `resolveClient(clientId: string): Promise<{ clientId: string; clientName: string; redirectUris: string[] }>` — CIMD (cached in `OAuthClient` until `cacheUntil`) or DCR row; unknown → `invalid_client`; `registerClient(body: unknown): Promise<{ client_id, client_name, redirect_uris, token_endpoint_auth_method: "none", grant_types, response_types, client_id_issued_at }>`
- Route `POST /oauth/register`: JSON body; `201` with the registration; `400 { error: "invalid_redirect_uri" | "invalid_client_metadata" }`; rate limit 10/min per `clientIp`, `429`.

- [ ] **Step 1: Write the failing unit tests** (stub `lookup`/`fetch`): `http://` URL rejected; host resolving to `10.0.0.1`, `127.0.0.1`, `169.254.169.254`, `::1`, `fd00::1` rejected; body over 64 KB rejected; redirect to another host rejected; `client_id` mismatch rejected; valid document accepted; `Cache-Control: max-age=999999` capped to 24 h.
- [ ] **Step 2: Write the failing integration tests**: register with `redirect_uris: ["http://localhost:0/callback"]` → 201 and `resolveClient` returns it; `redirect_uris: ["http://evil.example/cb"]` → 400; CIMD client resolved twice within cache → one fetch.
- [ ] **Step 3: Run** — Expected: FAIL.
- [ ] **Step 4: Implement.** DNS via `node:dns/promises` `lookup(host, { all: true })`; fetch with `redirect: "manual"`, `AbortSignal.timeout(5000)`, stream-read up to 64 KB. Connect to the resolved address is not pinned (accepted risk; document in a code comment).
- [ ] **Step 5: Run** `npx vitest run` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(oauth): client metadata documents and dynamic registration`

### Task 5: Fresh sign-in and consent page

**Files:**
- Create: `src/lib/oauth/fresh-auth.ts`, `src/lib/oauth/authorize-request.ts`, `src/app/oauth/authorize/page.tsx`, `src/app/oauth/authorize/consent-actions.ts`
- Modify: `src/app/admin/login/page.tsx`, `src/app/admin/login/login-form.tsx`, `src/app/admin/actions.ts` (`loginAction`), `src/app/admin/login/verify/page.tsx`, `src/app/admin/login/verify/verify-form.tsx`, `src/app/admin/security-actions.ts` (`verifyCodeAction`, `passkeyLoginVerifyAction`), `src/lib/admin-session.ts` (pending session carries `next`)
- Test: `tests/integration/oauth-authorize.test.ts`

**Interfaces:**
- Produces (`authorize-request.ts`): `parseAuthorizeRequest(params: URLSearchParams): Promise<AuthorizeRequest>` — `AuthorizeRequest = { clientId, clientName, redirectUri, codeChallenge, state: string | null, scope: "admin" }`; throws `OAuthError` with `redirectable: boolean` (invalid client/redirect URI → not redirectable). Rules: `response_type=code`, `code_challenge_method=S256`, `scope` absent or `admin`, `resource` absent or equal to `mcpResource()` else `invalid_target` (Review Focus 3).
- Produces (`fresh-auth.ts`): `isSafeNext(next: string): boolean` (same-origin path starting with `/oauth/authorize?`); `markFreshSignIn(next: string): Promise<void>` sets cookie `fici_oauth_fresh` = `signPayload(secret, "oauth-fresh", { exp: now+300, next: sha256Hex(next) })`; `hasFreshSignIn(next: string): Promise<boolean>`; `consumeFreshSignIn(): Promise<void>`
- Produces (`consent-actions.ts`): `allowAction(formData: FormData): Promise<void>` (re-parses the request from hidden `query`, checks `hasFreshSignIn`, `issueCode`, consumes marker, `redirect(redirectUri + ?code&state&iss)`), `denyAction(formData: FormData): Promise<void>` (redirect with `error=access_denied&state&iss`)
- Page behaviour (`/oauth/authorize`):
  1. Not redirectable error → error page with message.
  2. `factorState().enabled === false` → page: "Turn on two-factor sign-in on the Security page first." with link `/admin/security` (sign-in required to get there).
  3. `!hasFreshSignIn(fullPathWithQuery)` → `redirect("/admin/login?next=" + encodeURIComponent(fullPathWithQuery))`.
  4. Otherwise consent: "**{clientName}** wants full access to this fic-invoicing instance: projects, Fatture in Cloud companies, invoices and App Store settings." + redirect host + (CIMD) client_id host; *Allow* / *Deny* forms with hidden `query`.
- Login changes: login page renders the form even when `isAdmin()` if `next` is safe; hidden `next` in the form; `loginAction` passes `next` into the pending session; after the second factor (`verifyCodeAction`, `passkeyLoginVerifyAction`), if `next` is safe: `markFreshSignIn(next)` and redirect there (the passkey action returns `{ next }` so the client navigates). Without 2FA, `loginAction` never marks fresh (authorize refuses anyway).

- [ ] **Step 1: Write the failing tests** (cookie jar + `redirect` mocks as in `tests/integration/admin-2fa.test.ts`; render the page by calling the default export and inspecting the thrown redirect / returned element props, or test `parseAuthorizeRequest` + a small `authorizeDecision(params)` helper the page uses — builder's choice):
  - no second factor → decision `"needs_2fa"`.
  - valid admin session cookie but no fresh marker → redirect to `/admin/login?next=...` (Review Focus 1).
  - password + TOTP with `next` → marker set, redirect to `next`; decision `"consent"`.
  - marker for a different `next` → login redirect.
  - `allowAction` → redirect to `http://localhost:<port>/callback?code=…&state=xyz&iss=http%3A%2F%2Flocalhost%3A3000`; code exchangeable once; marker consumed (second `allowAction` → login redirect).
  - `resource=https://other/api/mcp` → `invalid_target` redirected to the client with `error=invalid_target`.
  - `next=https://evil.example` ignored by login (goes to `/admin`).
- [ ] **Step 2: Run** `npx vitest run tests/integration/oauth-authorize.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Consent page styles: reuse `.login` layout classes from `globals.css`.
- [ ] **Step 4: Run** `npx vitest run && npm run lint && npm run typecheck` — Expected: PASS (existing 2FA tests unchanged).
- [ ] **Step 5: Commit** `feat(oauth): fresh sign-in and consent page`

### Task 6: Token, revocation and metadata endpoints

**Files:**
- Create: `src/app/oauth/token/route.ts`, `src/app/oauth/revoke/route.ts`, `src/app/.well-known/oauth-authorization-server/route.ts`, `src/app/.well-known/oauth-protected-resource/route.ts`, `src/app/.well-known/oauth-protected-resource/api/mcp/route.ts`, `src/lib/oauth/metadata.ts`
- Test: `tests/integration/oauth-endpoints.test.ts`

**Interfaces:**
- Produces (`metadata.ts`): `authorizationServerMetadata(): Record<string, unknown>` (exact keys from the spec, section 2 table: `issuer`, `authorization_endpoint` `/oauth/authorize`, `token_endpoint` `/oauth/token`, `registration_endpoint` `/oauth/register`, `revocation_endpoint` `/oauth/revoke`, `scopes_supported ["admin"]`, `response_types_supported ["code"]`, `grant_types_supported ["authorization_code","refresh_token"]`, `code_challenge_methods_supported ["S256"]`, `token_endpoint_auth_methods_supported ["none"]`, `revocation_endpoint_auth_methods_supported ["none"]`, `client_id_metadata_document_supported true`, `authorization_response_iss_parameter_supported true`); `protectedResourceMetadata(): { resource, authorization_servers: [issuer], scopes_supported: ["admin"], bearer_methods_supported: ["header"], resource_name: "fic-invoicing" }`
- Token route: `application/x-www-form-urlencoded`; `grant_type=authorization_code` (`code`, `redirect_uri`, `client_id`, `code_verifier`, optional `resource` must equal `mcpResource()`) or `refresh_token` (`refresh_token`, `client_id`, optional `resource`); success `200` JSON `TokenSet` with `Cache-Control: no-store`; errors `400 { error, error_description }` (RFC 6749 codes from `OAuthError`); rate limit 30/min per IP → `429`.
- Revoke route: always `200` (RFC 7009).

- [ ] **Step 1: Write the failing tests**: metadata routes return exactly the values above with `PUBLIC_BASE_URL="http://localhost:3000/"` (trailing slash → no double slash; Review Focus 4); token exchange without `resource` succeeds and the token passes `verifyAccessToken` (Review Focus 3); with `resource=http://localhost:3000/api/other` → `400 invalid_target`; concurrent refresh with the same refresh token (two `Promise.all` calls) → at most one success and the grant ends revoked (Review Focus 2); `grant_type=password` → `unsupported_grant_type`; revoke then token invalid.
- [ ] **Step 2: Run** `npx vitest run tests/integration/oauth-endpoints.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Refresh rotation inside a transaction with `SELECT … FOR UPDATE` on the token row (same technique as `src/lib/fic/tokens.ts`) so concurrent refreshes serialize.
- [ ] **Step 4: Run** `npx vitest run` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(oauth): token, revocation and discovery endpoints`

### Task 7: MCP endpoint, auth and first tools

**Files:**
- Modify: `package.json` (`npm install @modelcontextprotocol/sdk`)
- Create: `src/app/api/mcp/route.ts`, `src/lib/mcp/server.ts`, `src/lib/mcp/auth.ts`, `src/lib/mcp/define.ts`, `src/lib/mcp/tools/overview.ts`, `src/lib/mcp/tools/projects.ts`
- Test: `tests/integration/mcp.test.ts`, `tests/helpers/mcp.ts`

**Interfaces:**
- Produces (`auth.ts`): `authenticateMcp(request: Request): Promise<{ grantId: string } | Response>` — on failure a `401` with `WWW-Authenticate: Bearer resource_metadata="${issuer()}/.well-known/oauth-protected-resource", scope="admin"` (+ `, error="invalid_token"` when a token was sent)
- Produces (`define.ts`): `defineTool<S extends z.ZodRawShape>(spec: { name: string; title: string; description: string; input: S; kind: "read" | "write" | "confirm"; run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown> }): ToolDef`; `registerTools(server: McpServer, tools: ToolDef[]): void` — sets annotations (`read` → `readOnlyHint: true`; `confirm` → `destructiveHint: true` and `_meta["anthropic/requiresUserInteraction"] = true`), returns results as `{ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result }`, maps `ApiError` to `{ isError: true, content: [{ type: "text", text: message }] }`, other errors to `isError` with "Internal error" (logged). Every tool module exports `tools: ToolDef[]`.
- Produces (`server.ts`): `createMcpServer(): McpServer` — name `fic-invoicing`, version from `package.json`, `instructions` (spec section 3: domain summary accounts → companies → projects → invoices, Apple accounts; fiscal choices belong to the user; projects start in dry run; going live only on explicit request); registers all tool modules (later tasks append to the list).
- Route: `POST`, `GET`, `DELETE` → `authenticateMcp`, then a new server + the SDK's web-standard Streamable HTTP transport in **stateless** mode with JSON responses (`sessionIdGenerator: undefined`, `enableJsonResponse: true`). If the installed SDK version lacks a web-standard transport or `_meta` on `registerTool`, fall back to the low-level `Server` with a `tools/list` handler; record the choice in a comment.
- Tools in this task:
  - `get_overview` (read) → `getOverview()`
  - `get_api_guide` (read) → `{ markdown: apiGuideMarkdown(env.publicBaseUrl()) }`
  - `list_projects` (read), `get_project` (read, `{ projectId }`)
  - `create_project` (write, `{ name, slug?, companyId? }`) — result includes `apiKey` and `note: "Shown once. Store it in the app's environment now."`
  - `update_project` (write, `{ projectId, ...projectUpdateSchema.shape }` — no `dryRun`)
  - `set_project_dry_run` (write, `{ projectId }`) → `setProjectDryRun(id, true)`
  - `set_project_live` (confirm, `{ projectId }`) → `setProjectDryRun(id, false)`
  - `rotate_api_key` (confirm, `{ projectId }`)
  - `select_project_company` (write, `{ projectId, companyId? , accountId?, ficCompanyId? }`; exactly one of `companyId` or the pair)
  - `test_invoice` (write, `{ projectId, category, amountCents?, description?, customer? }`)

- [ ] **Step 1: Write `tests/helpers/mcp.ts`**: `mintAccessToken(): Promise<string>` (issueCode + exchangeCode with a fixed verifier) and `mcpClient(token: string): Promise<Client>` — an SDK `Client` over `StreamableHTTPClientTransport` whose `fetch` is routed to the route handlers (`POST`/`GET`/`DELETE` from `src/app/api/mcp/route.ts`).
- [ ] **Step 2: Write the failing tests**: no token → 401 and `WWW-Authenticate` exactly `Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource", scope="admin"`; bad token → same plus `error="invalid_token"`; `PUBLIC_BASE_URL` with trailing slash and a request to `http://internal:8080/api/mcp` → header still uses `http://localhost:3000` (Review Focus 4); `tools/list` contains the ten tools, `set_project_live` and `rotate_api_key` carry `_meta["anthropic/requiresUserInteraction"] === true`, `list_projects` has `readOnlyHint: true`, `update_project` input schema has no `dryRun`; `create_project` then `get_project` → `dryRun: true`, no `apiKeyHash` anywhere in the JSON; `set_project_live` → `dryRun: false`; tool error (unknown projectId) → `isError: true` with text `not found` style message.
- [ ] **Step 3: Run** `npx vitest run tests/integration/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npx vitest run && npm run lint && npm run typecheck && npm run build` — Expected: PASS; `SITE_BUILD=github npx next build` also succeeds.
- [ ] **Step 6: Commit** `feat(mcp): authenticated MCP endpoint with overview and project tools`

### Task 8: Tools — Fatture in Cloud, companies, invoices

**Files:**
- Create: `src/lib/mcp/tools/fic.ts`, `src/lib/mcp/tools/companies.ts`, `src/lib/mcp/tools/invoices.ts`
- Modify: `src/lib/mcp/server.ts`
- Test: `tests/integration/mcp-tools.test.ts`

**Interfaces:**
- Consumes: Task 1/2 services, `defineTool`.
- Tools (kind):
  - `list_fic_accounts` (read), `list_fic_companies` (read, `{ accountId }`)
  - `start_fic_connection` (write, `{ projectId?, accountId? }`) → `{ url, instructions: "Open this link in a browser where you are signed in to the panel, authorize, then tell me when you are done." }`
  - `rename_fic_account` (write), `disconnect_fic_account` (confirm), `remove_fic_account` (confirm)
  - `get_company` (read), `update_company` (write, `{ companyId, ...companySettingsSchema.partial().shape }`), `remove_company` (confirm), `get_fic_options` (read, `{ companyId }`)
  - `list_invoices` (read, `InvoiceFilter` shape), `get_invoice` (read)
  - `retry_invoice` (confirm), `confirm_not_in_fic` (confirm), `delete_invoice` (confirm) — all `{ invoiceId }`, project or Apple invoices alike

- [ ] **Step 1: Write the failing tests**: each tool listed is in `tools/list` with the kind's annotations; `start_fic_connection` URL starts with the FIC authorize URL and its `state` verifies with `verifyOAuthState`; `update_company` with `{ numeration: "/A" }` changes only numeration; `delete_invoice` on an invoice sent to SDI → `isError`; `list_invoices({ status: "FAILED" })` returns only failed.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): Fatture in Cloud, company and invoice tools`

### Task 9: Tools — Apple, security, parity check

**Files:**
- Create: `src/lib/mcp/tools/apple.ts`, `src/lib/mcp/tools/security.ts`, `src/lib/mcp/parity.ts`
- Modify: `src/lib/mcp/server.ts`
- Test: `tests/integration/mcp-apple.test.ts`, `tests/unit/mcp-parity.test.ts`

**Interfaces:**
- Tools (kind):
  - `list_apple_accounts` (read), `get_apple_account` (read)
  - `get_apple_key_upload_link` (read, `{ appleAccountId? }`) → `{ url }`
  - `save_apple_account` (write, `{ appleAccountId?, ...appleAccountInputSchema.shape }`, no `dryRun`); description says: prefer `get_apple_key_upload_link` for the private key unless the user explicitly wants to pass it here
  - `set_apple_account_dry_run` (write), `set_apple_account_live` (confirm)
  - `check_apple_account` (write), `discover_apple_products` (write), `assign_apple_products` (write)
  - `issue_apple_invoice` (confirm, `{ appleAccountId, reportId, amounts, date, transactionId? }`)
  - `set_apple_report_dismissed` (write), `remove_apple_account` (confirm)
  - `get_security_status` (read) → `{ factors: factorState() summary (passkey names, authenticator on/off, recovery codes left), connectedApps: listGrants() }`
  - `revoke_connected_app` (confirm, `{ grantId }`)
- Produces (`parity.ts`): `export const PARITY: Record<string, { tool: string } | { panelOnly: string }>` keyed by every exported function name of `src/app/admin/actions.ts` and `src/app/admin/security-actions.ts`. Panel-only entries with reasons: `loginAction`, `logoutAction`, `verifyCodeAction`, `passkeyLoginOptionsAction`, `passkeyLoginVerifyAction` ("sign-in happens in the browser"); `startTotpAction`, `cancelTotpAction`, `confirmTotpAction`, `disableTotpAction`, `passkeyRegisterOptionsAction`, `passkeyRegisterVerifyAction`, `renamePasskeyAction`, `removePasskeyAction`, `regenerateRecoveryAction` ("second-factor settings need a browser and must not be changeable with a token"). Retry/delete Apple invoice actions map to `retry_invoice`/`delete_invoice`.

- [ ] **Step 1: Write the failing parity test**: import both action modules (with `next/headers`, `next/navigation` mocked), take `Object.keys(module)` of exported functions, assert every name is a key of `PARITY` and every `PARITY` key exists; every `{ tool }` value is a name registered by `createMcpServer()` (read via `tools/list` through the test client or an exported `ALL_TOOLS` list).
- [ ] **Step 2: Write the failing Apple tests** (reuse fixtures from `tests/integration/appstore.test.ts`): `save_apple_account` without key on create → `isError`; `issue_apple_invoice` carries the confirm `_meta`; `get_apple_key_upload_link` → `http://localhost:3000/admin/apple/new`; `revoke_connected_app` with the current grant → subsequent call gets HTTP 401.
- [ ] **Step 3: Run** — Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npx vitest run` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcp): Apple and security tools, parity check`

### Task 10: Connected apps on the Security page

**Files:**
- Modify: `src/app/admin/(panel)/security/page.tsx`, `src/app/admin/(panel)/security/security-forms.tsx` (if forms live there), `src/app/admin/security-actions.ts`, `src/lib/mcp/parity.ts`
- Test: `tests/integration/admin-2fa.test.ts` (extend) or `tests/integration/oauth-grants.test.ts`

**Interfaces:**
- Produces: `revokeGrantAction(formData: FormData): Promise<void>` (field `grantId`), `revokeAllGrantsAction(): Promise<void>` — both `requireAdmin()`, `revalidatePath("/admin/security")`. Parity: both map to `revoke_connected_app`.
- UI: section heading "Connected apps", one row per grant: client name, client id host, connected on, last used (or "never"), *Revoke*; *Revoke all* when more than one; empty state "No app is connected. Claude Code connects here when you install the fic-invoicing plugin." Use existing `SectionHead` and table/list styles.

- [ ] **Step 1: Write the failing test**: `revokeGrantAction` revokes only that grant; `revokeAllGrantsAction` revokes all; parity test still passes with the two new names.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the actions and the section.
- [ ] **Step 4: Run** `npx vitest run && npm run lint && npm run typecheck` — Expected: PASS. Start `npm run dev`, open `/admin/security`, check the section renders in light and dark mode.
- [ ] **Step 5: Commit** `feat(admin): connected apps on the Security page`

### Task 11: Plugin, skills and docs

**Files:**
- Create: `.claude-plugin/marketplace.json`, `plugin/.claude-plugin/plugin.json`, `plugin/skills/setup-invoicing/SKILL.md`, `plugin/skills/fic-invoicing/SKILL.md`, `plugin/README.md`
- Modify: `README.md` (new section "Use it from Claude Code" after "API"; Features list bullet; reverse-proxy note that `/.well-known/*` and `/oauth/*` must reach the app), `docs/deploy-pm2.md` (same proxy note if it has an nginx block), `src/components/home-page.tsx` (one feature line), `src/lib/api-guide.ts` (one line pointing agents to the plugin)

**Interfaces:**
- `marketplace.json`: `{ "name": "fic-invoicing", "owner": { "name": "Aleloca" }, "plugins": [{ "name": "fic-invoicing", "source": "./plugin", "description": "..." }] }`
- `plugin.json`: exactly the spec's block (section 5), plus `"version"` = `package.json` version and `"description"`.
- `setup-invoicing/SKILL.md`: frontmatter `name: setup-invoicing`, `description` triggering on "set up invoicing with fic-invoicing", "fammi il setup della fatturazione", "configure e-invoicing for this app"; body = the 8 steps of the spec's *Setup skill* section, with the tool names of Tasks 7–9, the env var names `FIC_INVOICING_API_KEY` and `FIC_INVOICING_URL`, "never print the API key", "never choose fiscal settings for the user; show `get_fic_options` choices", "remind them to check with their commercialista", Apple key via `get_apple_key_upload_link` first, and the version-skew rule.
- `fic-invoicing/SKILL.md`: `description` triggering on any question about invoices, projects, Fatture in Cloud companies or App Store payouts on fic-invoicing; body: domain model, start with `get_overview`, confirm-tools ask every time, going live only on explicit request, not tax advice, answer in the user's language.

- [ ] **Step 1: Write the files.**
- [ ] **Step 2: Run** `claude plugin validate ./plugin` and `claude plugin validate .` (marketplace) — Expected: no errors. If `${user_config.fic_invoicing_url}` in `url` is rejected, switch the server to `.mcp.json` inside `plugin/` with the same substitution and re-validate; record what worked in `plugin/README.md`.
- [ ] **Step 3: Run** `npm run lint && SITE_BUILD=github npx next build` — Expected: PASS.
- [ ] **Step 4: Commit** `feat(plugin): Claude Code plugin with setup skill; docs`

### Task 12: End-to-end check

**Files:**
- Test: `tests/integration/mcp-e2e.test.ts`

- [ ] **Step 1: Write the test**: with TOTP enabled — DCR register → `/oauth/authorize` (logged-in cookie, no marker) redirects to login → `loginAction` + `verifyCodeAction` with `next` → consent → `allowAction` → token exchange (no `resource`) → MCP `get_overview` → `create_project` → `select_project_company` → `update_company` → `test_invoice` ISSUED dry run → token refresh → `revoke_connected_app` → 401.
- [ ] **Step 2: Run** `npx vitest run tests/integration/mcp-e2e.test.ts` — Expected: PASS (all earlier tasks done).
- [ ] **Step 3: Manual check** in Claude Code: `npm run dev` with TOTP on; `/plugin marketplace add <repo path>`; install `fic-invoicing` with URL `http://localhost:3000`; run `/mcp` sign-in; in a sample repo ask "set up invoicing with fic-invoicing" and walk through to a dry-run test invoice. Confirm: browser opened the consent page after password + code; `set_project_live` prompted for permission. Note any Claude Code behaviour that differs from the spec (e.g. `resource` not sent) in `plugin/README.md`.
- [ ] **Step 4: Run the full suite** `npm run lint && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 5: Commit** `test(mcp): end-to-end OAuth and tool flow`

## Deviations from the spec

- `get_invoice_pdf_link` is dropped: the panel has no PDF download (only `/api/v1/invoices/{id}/pdf` with a project key), so it is not needed for parity.
- Panel actions `revokeGrantAction` / `revokeAllGrantsAction` are new (Task 10); both map to `revoke_connected_app`.

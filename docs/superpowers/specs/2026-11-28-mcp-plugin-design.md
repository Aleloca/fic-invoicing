# MCP server and Claude Code plugin

Status: draft for approval. Date: 2026-11-28.

## Intent

The operator of a fic-invoicing instance (the single admin, the same person who holds the panel password)
wants to do from Claude everything they can do from the admin panel, and in particular to say, inside the
repository of one of their apps, "set up invoicing with fic-invoicing" and have Claude register the project,
connect it to a Fatture in Cloud company, walk them through the fiscal configuration, wire the API into the
app and send a first dry-run invoice.

Delivered as a **Claude Code plugin** (published from this repository) that bundles:

- a remote **MCP server** served by the instance itself, protected by **OAuth** (sign-in with the panel
  password and the second factor in the browser);
- **skills** that tell Claude how to run the guided setup and how to behave around fiscal decisions.

## Goals

1. **Full parity with the admin panel**: every read and every action available in the panel is available as
   an MCP tool, including Fatture in Cloud accounts and companies, company defaults, project overrides,
   invoices (per project and across projects), and the whole App Store / Apple section. "Everything you can
   do in the panel, you can do from MCP" is the acceptance criterion.
2. **Guided setup from an app repository**, as described in [Setup skill](#setup-skill).
3. **Sign-in that keeps the second factor**: no long-lived secret pasted into a config file; a token is only
   issued after password + 2FA in the browser.
4. One installation per user pointing at their own instance (self-hosted, every URL differs).

## Non-goals

- Multiple users, roles or read-only access. There is one admin; a token has full admin rights.
- A public admin REST API. The MCP server is the only new programmatic surface.
- Changing the public `/api/v1` contract or the fiscal logic.
- Clients other than Claude Code are not a target, but nothing Claude-specific is required to connect
  except the optional per-tool confirmation flag.

## Anti-goals (failure even if it works)

- **Two implementations of the same rule.** If an MCP tool and a server action can disagree on validation or
  side effects, the work has failed. Logic moves into shared services; both call them.
- **Claude making fiscal choices.** Regime, VAT type, statements, stamp duty mode, numeration and going live
  are always asked to the user, with the options read from Fatture in Cloud. The plugin repeats the README's
  "not tax advice" warning.
- **Weakening the panel's security.** A stolen or leaked MCP token must not be able to lock the admin out or
  remove the second factor; tokens must be revocable from the panel; the OAuth endpoints must not open SSRF,
  open-redirect or code-replay holes.
- **Real invoices by accident.** Nothing in the setup turns off dry run or issues a real (non-dry-run)
  document without an explicit user request and a per-call confirmation.

## Constraints

- Next.js 16 App Router, Prisma 6, MySQL 8, zod, Vitest (existing stack). New dependency allowed:
  `@modelcontextprotocol/sdk`.
- The GitHub Pages build (`SITE_BUILD=github`) only takes `*.site.tsx` routes: new routes must not affect it.
- MCP authorization spec, revision 2026-07-28: the MCP server is an OAuth 2.1 resource server and must
  publish RFC 9728 protected resource metadata; the authorization server must publish RFC 8414 metadata;
  Client ID Metadata Documents (CIMD) are the preferred client registration method, Dynamic Client
  Registration (DCR, RFC 7591) is deprecated but still used by older clients; clients send the RFC 8707
  `resource` parameter; PKCE is mandatory.
- Claude Code facts (code.claude.com/docs/en/mcp, plugins reference), checked 2026-11-28:
  - supports CIMD (discovered automatically), DCR, and pre-registered clients;
  - discovery: on 401 follows `WWW-Authenticate: Bearer resource_metadata=...`, else
    `/.well-known/oauth-protected-resource`, then `/.well-known/oauth-authorization-server`;
  - redirect URI `http://localhost:<port>/callback`, random port unless `callbackPort` is fixed;
  - plugin `userConfig` values are prompted at install and substituted as `${user_config.KEY}` in MCP config;
  - `_meta["anthropic/requiresUserInteraction"]: true` on a tool makes Claude Code ask on every call, in every
    permission mode, with no "don't ask again". `readOnlyHint` lets read tools run in parallel.
    `destructiveHint` has no documented effect.
  - Not documented: whether Claude Code always sends `resource` and uses S256. The server must work whether
    or not `resource` is sent, and only accept S256.
- The panel's Fatture in Cloud OAuth callback requires the browser admin cookie: connecting an FIC account
  always happens in the browser.

## Approaches

| | Approach | Trade-off |
| --- | --- | --- |
| A | MCP inside the instance, admin token created in the panel | Simplest. The token skips 2FA and is a long-lived secret in the user's config. |
| **B (chosen)** | **MCP inside the instance, OAuth sign-in with password + 2FA** | No secret to copy, 2FA on every new grant, revocable. Needs a small OAuth authorization server in the instance. |
| C | Local stdio MCP package + new admin REST API | Two pieces to version together, same result as A. Discarded. |

The user chose **B**.

## Design

### 1. Shared admin services (refactor)

Today most panel logic lives inside server actions in `src/app/admin/actions.ts` and parses `FormData`
(for example `createProjectAction`, `updateCompanyAction`, `saveAppleAccountAction`).

Move each action's logic into plain functions under `src/lib/admin/` (one file per area: projects,
fic-accounts, companies, invoices, apple) that take typed input (zod-validated), return typed results and
throw typed errors (`src/lib/errors.ts` style). Server actions become thin: read `FormData`, call the service,
`revalidatePath` / `redirect`. MCP tools call the same services. The zod schemas are shared so tool input
schemas and form validation come from one definition.

This refactor must not change panel behaviour; existing integration tests are the safety net.

### 2. OAuth authorization server (inside the instance)

The instance is both the authorization server and the resource server. Issuer = `PUBLIC_BASE_URL`.
Resource (canonical MCP URI) = `${PUBLIC_BASE_URL}/api/mcp`.

**Endpoints**

| Path | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/api/mcp`) | RFC 9728: `resource`, `authorization_servers: [issuer]`, `scopes_supported: ["admin"]`, `bearer_methods_supported: ["header"]`. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414: endpoints below, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, `registration_endpoint`, `revocation_endpoint`, `authorization_response_iss_parameter_supported: true`. |
| `GET /oauth/authorize` | Authorization + consent (see flow). |
| `POST /oauth/token` | `authorization_code` and `refresh_token` grants. Public clients only (PKCE, no secret). |
| `POST /oauth/register` | DCR for older clients: accepts `client_name`, `redirect_uris` (loopback or https), returns a `client_id`; rate limited. |
| `POST /oauth/revoke` | RFC 7009. |

**Clients**

- **CIMD**: a `client_id` that is an https URL with a path. On first use the server fetches it with
  protections: https only, DNS result must not be a private/loopback/link-local address, 5 s timeout,
  64 KB limit, no redirects to other hosts, cached per its HTTP cache headers (max 24 h). The document must
  contain `client_id` equal to the URL, `client_name`, `redirect_uris`.
- **DCR**: registered clients stored in the database.
- **Redirect URIs**: a loopback URI (`http://localhost` or `http://127.0.0.1`, any port, per RFC 8252) matches
  a registered loopback URI with the same path regardless of port; any other URI must match exactly.

**Authorization flow**

1. `/oauth/authorize` validates `response_type=code`, `client_id`, `redirect_uri`, `code_challenge` (S256
   only), `state`, optional `scope` and `resource` (if present it must equal the canonical MCP URI).
   Invalid client or redirect URI → error page, never a redirect.
2. **Second factor required.** If no second factor is configured on the instance, show an error page
   ("Turn on two-factor sign-in on the Security page first", with a link) and issue nothing. Otherwise
   **always require a fresh sign-in**, even with a valid panel session: redirect to
   `/admin/login?next=<authorize URL>`; password + second factor; the login returns there. The fresh sign-in
   is proven by a short-lived signed marker (5 minutes, bound to the authorization request) set by the
   login when `next` is an authorize URL; the 12-hour panel session alone is not enough. (`next` accepted
   only for same-origin paths starting with `/oauth/authorize`.)
3. Consent page in the panel's style: "**{client_name}** wants full access to this fic-invoicing instance:
   projects, Fatture in Cloud companies, invoices and App Store settings." Shows the redirect host and, for
   CIMD, the client_id domain. Buttons *Allow* / *Deny*. CSRF-protected form.
4. *Allow* → a single-use code (random, stored hashed, 60 s TTL) bound to client, redirect URI, code
   challenge, resource and the current `sessionVersion`; redirect with `code`, `state`, `iss`.
5. `/oauth/token` checks code, PKCE verifier, redirect URI, client; issues:
   - access token: opaque random, stored hashed, **1 hour**, audience = MCP resource;
   - refresh token: opaque, stored hashed, **rotating**, grant expires after **30 days without use**.
     Reusing an already-rotated refresh token revokes the whole grant.
   A code used twice revokes the tokens issued from it.

**Grants and revocation**

- A grant (one per authorization) records client id and name, created at, last used at, last IP, and the
  `sessionVersion` at issue time.
- The Security page gets a **Connected apps** section listing grants with *Revoke* (and *Revoke all*).
- Any change to the second factors already bumps `sessionVersion`; grants issued under an older version stop
  working, like browser sessions. Logging out of the panel does not revoke grants.
- A grant also stores an HMAC (keyed with `SESSION_SECRET`) of `ADMIN_PASSWORD`. Changing the password, or
  `SESSION_SECRET`, invalidates every grant, checked on each token use. (Browser sessions keep today's
  behaviour; out of scope.)
- Rate limits on `/oauth/token` and `/oauth/register` using the existing in-memory limiter.

**Data model**: new tables `oauth_clients` (DCR registrations, cached CIMD documents), `oauth_codes`,
`oauth_grants`, `oauth_tokens` (access and refresh, hashed, with expiry and rotation chain). One migration.

### 3. MCP endpoint

- `POST /api/mcp` (and `GET`/`DELETE` as the transport requires), Streamable HTTP, **stateless** (a new
  server per request, no session storage), built with `@modelcontextprotocol/sdk`.
- Every request needs `Authorization: Bearer <access token>`; missing/invalid/expired → `401` with
  `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource", scope="admin"`
  (and `error="invalid_token"` when a token was sent). Token audience must be the MCP resource.
- Tool errors are returned as MCP tool results with `isError: true` and the same human-readable message the
  panel shows, never stack traces.
- Server `instructions` (sent at initialize): short summary of the domain (accounts → companies → projects →
  invoices; Apple accounts), the rule that fiscal choices are the user's, and that dry run is the default.

### 4. Tools (full parity)

Naming: `snake_case`, verb first. Read tools carry `readOnlyHint: true`. Tools marked **confirm** carry
`_meta["anthropic/requiresUserInteraction"]: true` and `destructiveHint: true`. Every tool that changes data
returns the updated object so Claude can show the result.

**Overview and reference**

- `get_overview` — instance status: projects with readiness (`connectionState`, missing configuration, dry
  run/live), FIC accounts needing reconnection, failed invoices count, Apple reports waiting. Used as the
  first call in most conversations.
- `get_api_guide` — the Markdown of `apiGuideMarkdown(PUBLIC_BASE_URL)`, used to write the integration.

**Projects**

- `list_projects`, `get_project` (resolved config with which values are inherited vs custom, readiness,
  key prefix, never the key).
- `create_project` (name, optional slug, optional companyId) → returns the **plaintext API key once**, with a
  note that it cannot be read again.
- `update_project` — every override field of the project page (VAT types, payment account/method,
  numeration, item code, statements per category, SDI payment code, stamp duty mode/VAT type, send to SDI,
  active). Setting a field to `null` means "inherit".
- `set_project_dry_run` — turns dry run **on** only; free.
- `set_project_live` — turns dry run **off**; **confirm**. (The confirm flag is fixed per tool, so going live
  is its own tool. `update_project` does not take `dryRun`, even though the panel form saves it together with
  the overrides.)
- `rotate_api_key` — **confirm**; returns the new key once.
- `select_project_company` — companyId of an already-known company, or `accountId` + FIC company id.
- `test_invoice` — sends a sample invoice for a project **forced to dry run** (customer category chosen by
  the caller, sample data provided by the caller or defaulted), through the same `createInvoice` service as
  `/api/v1`. Not in the panel; added because the setup needs it and it cannot create anything in FIC. Needs
  a connected company (the totals endpoint is called). The rows stay as ordinary dry-run invoices, exactly as
  when a developer tests through the API; idempotency keys are `mcp-test-<random>`. No schema change, no
  hiding from counts.

**Fatture in Cloud accounts and companies**

- `list_fic_accounts` (with companies and status), `list_fic_companies` (companies available in an account,
  including ones not used yet).
- `start_fic_connection` (optional projectId, optional accountId for reconnect) → returns the authorize URL
  to open in the browser (the user must be signed in to the panel in that browser; the callback lands on the
  panel page). Claude then polls `list_fic_accounts` / `get_project` after the user says they are done.
- `rename_fic_account`; `disconnect_fic_account` (**confirm**); `remove_fic_account` (**confirm**).
- `get_company` (defaults + projects using it), `update_company` (every default-settings field),
  `remove_company` (**confirm**).
- `get_fic_options` — VAT types, payment accounts, payment methods for a company (`loadLookups`), so Claude
  can show real choices.

**Invoices**

- `list_invoices` — filters of the cross-project page: project, status, period (`from`/`to`), page; includes
  counts by status and live total.
- `get_invoice`.
- `get_invoice_pdf_link` — returns a link to the courtesy PDF in the panel (opened in the browser), not the
  bytes.
- `retry_invoice` (**confirm**), `confirm_not_in_fic` (**confirm**), `delete_invoice` (**confirm**; only when
  not sent to SDI, same rule `isDeletable`).

**App Store / Apple**

- `list_apple_accounts`, `get_apple_account` (settings, apps, products, assignments, reports with status).
- `save_apple_account` — create or update: label, issuer id, key id, vendor number, private key (`.p8`
  contents, optional on update; see below), company, item name, VAT type, payment account/method, SDI payment
  code, statement, customer (Apple) data, start period. Tests the credentials against Apple like the panel.
- `check_apple_account` (look for new reports), `discover_apple_products`, `assign_apple_products`.
- `set_apple_account_dry_run` (on, free) and `set_apple_account_live` (off, **confirm**); `save_apple_account`
  does not take `dryRun` (new accounts start in dry run).
- `issue_apple_invoice` (report, amounts per group, date, transaction id) — **confirm**, always (the flag
  cannot depend on the account's state).
- `set_apple_report_dismissed`.
- `retry_apple_invoice` (**confirm**), `delete_apple_invoice` (**confirm**), `remove_apple_account`
  (**confirm**).

**Admin security** (decided: settings stay panel-only)

- `get_security_status` — which factors are on (passkeys by name, authenticator app, recovery codes left) and
  connected apps (grants).
- `revoke_connected_app` — revoke one grant (including the current one).
- Panel-only, with this reason in the parity list: adding/removing passkeys, setting up/disabling the
  authenticator app, regenerating recovery codes (WebAuthn and QR need a browser; a token must never be able
  to remove the second factor). Login/logout/verify actions are panel-only by nature.

**Parity check**: a unit test lists every exported function of `src/app/admin/actions.ts` (and
`security-actions.ts` per the answer to open question 1) and fails if one is not mapped to a tool or
explicitly listed as panel-only with a reason. New panel features then cannot silently skip MCP.

### 5. Plugin

Lives in this repository so one `git tag` releases both.

```
.claude-plugin/marketplace.json          # marketplace "fic-invoicing" with one plugin, source ./plugin
plugin/
  .claude-plugin/plugin.json            # name, version, description, userConfig, mcpServers
  skills/
    setup-invoicing/SKILL.md            # the guided setup
    fic-invoicing/SKILL.md              # general use: domain model, fiscal rules of conduct
  README.md
```

`plugin.json`:

```json
{
  "name": "fic-invoicing",
  "userConfig": {
    "fic_invoicing_url": {
      "type": "string",
      "title": "fic-invoicing URL",
      "description": "Base URL of your instance, for example https://invoices.example.com",
      "required": true
    }
  },
  "mcpServers": {
    "fic-invoicing": { "type": "http", "url": "${user_config.fic_invoicing_url}/api/mcp" }
  }
}
```

Install: `/plugin marketplace add Aleloca/fic-invoicing`, then `/plugin install fic-invoicing@fic-invoicing`
(asks the URL). First tool call → Claude Code opens the browser for sign-in. Verify with
`claude plugin validate`.

### Setup skill

`setup-invoicing` triggers on requests like "set up invoicing with fic-invoicing" / "fammi il setup della
fatturazione". Steps:

1. `get_overview` (also returns the server version). If the user is not signed in, the MCP sign-in happens
   first (it needs two-factor sign-in turned on in the panel; if it is off, tell the user to enable it on
   the Security page). If a tool the skill needs is missing (instance older than the plugin), say which version is needed
   and stop that step.
2. Read the repository: app name, stack, where payments are confirmed (webhook, checkout success handler),
   how env vars are loaded. Propose the project name; ask if a project for this app already exists in the
   list.
3. `create_project`. Write the API key straight into the app's env file (`.env`, `.env.local`, whatever the
   repo uses) as `FIC_INVOICING_API_KEY`, plus `FIC_INVOICING_URL`; check the file is git-ignored; never echo
   the key in chat. Add the names (without values) to `.env.example` if the repo has one.
4. Company: if companies exist, ask which one; otherwise `start_fic_connection` and wait for the user.
5. Fiscal configuration: new company → ask regime, VAT type, non-taxable VAT type, payment account and
   method, numeration, stamp duty mode and its VAT type, SDI auto-send, showing options from
   `get_fic_options`; existing company → show its defaults and ask only what this project changes (typical:
   numeration). Remind the user to check with their commercialista. Never pick for them.
6. Integration: `get_api_guide`, then write the code in the app at the payment-confirmed point, with an
   idempotency key derived from the order/payment id, mapping the app's customer data to the customer
   categories. Show the diff.
7. `test_invoice` in dry run for each customer category the app sells to; show results; fix configuration
   until they pass. Optionally run the app's own code path against the dry-run project.
8. End with a summary: project, company, what's custom, still in dry run. Going live only on an explicit
   request, through `set_project_dry_run` (confirmed per call).

### 6. Panel and docs changes

- Security page: **Connected apps** section (grants, revoke).
- Login: support `next` for the OAuth return.
- Consent page under `/oauth/authorize`.
- README: section "Use it from Claude Code" (install, sign-in, what the tools can do, revocation); reverse
  proxy note: `/.well-known/*` and `/oauth/*` must reach the app.
- Home page / API reference page: a short mention of the plugin.

### 7. Testing

- Unit: PKCE, redirect URI matching (loopback ports), CIMD validation and SSRF guard (private IPs, redirects,
  size), token hashing/expiry, parity check.
- Integration (existing MySQL test DB, stubbed `fetch`): full OAuth flow (authorize with admin session →
  consent → code → token → MCP call → refresh rotation → reuse detection → revocation → sessionVersion
  bump), with and without `resource`; DCR; 401 + `WWW-Authenticate` shape; a tool per area through the SDK
  client against the route handler, including confirm-flag presence on the destructive ones; refactored
  server actions still pass the current tests.
- Manual: install the plugin from a local marketplace in Claude Code against `npm run dev` and run the
  setup on a sample repo.

## Decisions taken in review

- **Grant needs a fresh second factor**; refused when the instance has no second factor (section 2).
- **Security settings panel-only**, MCP can read status and revoke connected apps (section 4).
- **Apple `.p8` key**: `save_apple_account` accepts it (parity), but the skills first offer a link to the
  panel's Apple account form for the key upload (`get_apple_key_upload_link`, returns the panel URL of the
  new/edit form) and use the tool for everything else; the key goes through the chat only if the user says
  so.
- **Going live is its own confirmed tool** (`set_project_live`, `set_apple_account_live`); `issue_apple_invoice`
  always asks.
- **Test invoices** are ordinary dry-run rows.
- **Password or `SESSION_SECRET` change revokes all grants.**
- **Version skew**: `get_overview` returns the server version; skills stop a step whose tool is missing.

## Left to the builder

- Exact file split of the services, tool input schemas (from the shared zod schemas), naming of the OAuth
  tables.
- Whether to use the SDK's auth helpers or a small own implementation of the OAuth endpoints (must satisfy
  the behaviour above).
- Consent page copy (follow DESIGN.md and PRODUCT.md tone).
- Default sample data for `test_invoice`.

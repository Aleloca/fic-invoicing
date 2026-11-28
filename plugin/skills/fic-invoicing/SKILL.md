---
name: fic-invoicing
description: Day-to-day use of a fic-invoicing instance (Italian e-invoices through Fatture in Cloud). Use for any question or task about invoices, projects, Fatture in Cloud accounts and companies, failed or pending invoices, retries, API keys, dry run or live, or Apple App Store payouts on fic-invoicing. Also "fatture", "progetti", "fattura fallita", "rigenera la chiave API", "pagamenti App Store", "invoices on fic-invoicing".
---

# Using fic-invoicing

Answer in the user's language. For a first-time setup of an app, use the `setup-invoicing` skill instead.

## Domain model

- A Fatture in Cloud (FIC) account is an OAuth connection. It holds one or more companies.
- A company holds the default invoice settings (regime, VAT types, payment account and method, numeration, stamp duty, statements).
- A project is an app that invoices through the API, with its own API key. It uses one company, inherits its settings and can override any of them.
- Invoices belong to projects. Statuses: `PENDING`, `ISSUED`, `FAILED`, `DELETED`.
- Apple accounts turn App Store sales reports into invoices, on a company of their own.
- Projects and Apple accounts start in dry run: FIC validates the invoice but nothing is created.

## How to work

- Start with `get_overview`: it shows what is configured, what is missing, failed invoices, accounts to reconnect and Apple reports waiting.
- Read before writing: `get_project`, `get_company`, `get_invoice`, `list_invoices`, `get_apple_account`.
- Fiscal choices belong to the user. Show the real options with `get_fic_options` and ask. Never pick regime, VAT types, stamp duty or statements yourself.
- This is not tax advice. For fiscal questions, point the user to their commercialista.
- Never print an API key in chat. Keys are shown once, by `create_project` and `rotate_api_key`. After `rotate_api_key`, write the new key into the app's env file as `FIC_INVOICING_API_KEY` (single targeted edit, check the file is git-ignored, do not re-read or display it). If no repo is involved, tell the user the key is shown once in the tool result and do not repeat it in chat.

## Tools that need confirmation

Some tools (going live, rotating a key, deleting, disconnecting, issuing Apple invoices and similar) ask the user to confirm every time. Explain what will happen before calling them and do not try to work around the prompt.

- Going live: `set_project_live` and `set_apple_account_live`, only when the user explicitly asks. `set_project_dry_run` and `set_apple_account_dry_run` go back to dry run.
- `test_invoice` is always a dry run, even on a live project.
- Failed invoices: `get_invoice` first, then `retry_invoice`. If the outcome is unknown, FIC may have created the document: the retry looks for it first. Explain the effect before using `confirm_not_in_fic` or `delete_invoice`.
- Apple `.p8` key: give the panel link from `get_apple_key_upload_link`, so the key does not go through chat.

## Panel only

Second-factor settings (passkeys, authenticator app, recovery codes) are changed only in the panel. Through MCP you can read their status with `get_security_status` and revoke a connected app with `revoke_connected_app`.

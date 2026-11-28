---
name: setup-invoicing
description: Guided setup of electronic invoicing for the current app with a fic-invoicing instance (Fatture in Cloud). Use when the user asks to "set up invoicing with fic-invoicing", "configure e-invoicing for this app", "add invoicing to this project", "fammi il setup della fatturazione", "configura la fatturazione elettronica per questa app" or "collega questa app a fic-invoicing".
---

# Set up invoicing for this app

You wire the current repository to a fic-invoicing instance through its MCP tools. Answer in the user's language. Work through the steps in order, and tell the user what you are about to do before each one that changes something.

Rules that hold for the whole setup:

- Inspect the repository before creating anything.
- Never print the API key in chat. It goes straight into the app's env file.
- Never choose fiscal settings for the user. Show the choices from `get_fic_options` and ask.
- Never call `set_project_live` unless the user explicitly asks for it. The setup ends in dry run.
- This is not tax advice. Remind the user to check the fiscal choices with their commercialista.

## 1. Check the connection

Call `get_overview`. It also returns the server version.

- If the sign-in is refused because two-factor sign-in is off, tell the user to turn it on in the panel (Security page) and try again.
- Version skew: if a tool this skill names is missing, the instance is older than the plugin. Say which tool is missing, say the instance must be updated to the same version as this plugin (see plugin.json), and stop that step.

## 2. Read the repository

Find the app name, the stack, where a payment is confirmed (a webhook, a checkout success handler) and how env vars are loaded. Call `list_projects`: if a project for this app already exists, ask whether to reuse it. Otherwise propose a project name and ask for confirmation.

## 3. Create the project and the keys

Call `create_project`. The API key in its result is shown once.

- Get the instance base URL by calling `get_api_guide` now: the guide states it as "Base URL" (`<base>/api/v1`); use the part before `/api/v1`. If you cannot read it there, ask the user. Never guess it.
- Write the key directly into the app's env file (`.env`, `.env.local`, whatever the repo uses) as `FIC_INVOICING_API_KEY`, and add `FIC_INVOICING_URL` with the base URL (no trailing slash). Use a single targeted edit or append, and do not re-read or display the env file afterwards.
- Check the env file is git-ignored (`git check-ignore`). If it is not, add it to `.gitignore` first.
- If the repo has `.env.example`, add both names without values.
- Never echo the key in chat. If a project already exists and its key is lost, use `rotate_api_key` only after the user agrees.

## 4. Company

Call `list_fic_accounts`, then `list_fic_companies` for each connected account.

- If companies exist, ask which one this project invoices from, then `select_project_company`.
- Otherwise call `start_fic_connection` (pass the project id so the user returns to it). Tell the user to open the link in a browser where they are signed in to the panel, authorize Fatture in Cloud, and say when they are done. Wait for them, then `select_project_company`.

## 5. Fiscal configuration

Call `get_project` to see which values are inherited from the company and which are custom, and `get_fic_options` for the real VAT types, payment accounts and payment methods.

- New company: ask each choice, with the options listed: fiscal regime, VAT type, non-taxable VAT type, payment account and method, numeration, stamp duty mode and its VAT type, automatic sending to SDI. Save company-level values with `update_company`.
- Existing company: show its defaults and ask only what this project changes (typically the numeration). Save project-level values with `update_project`.
- Remind the user to check these choices with their commercialista. Never pick for them.

## 6. Integration code

Call `get_api_guide` and write the integration at the point where a payment is confirmed.

- Derive the `idempotencyKey` from the order or payment id, so a repeated webhook never issues two invoices.
- Map the app's customer data to the customer categories.
- Read the key and URL from `FIC_INVOICING_API_KEY` and `FIC_INVOICING_URL`.
- Show the diff to the user.

## 7. Test in dry run

For each customer category the app sells to, call `test_invoice`. It is always a dry run. Show the results. If one fails, fix the configuration (`update_project`, `update_company`) or the mapping and run it again until it passes. Use `list_invoices` or `get_invoice` to inspect a result. Optionally run the app's own code path against the project, still in dry run.

## 8. Summary

End with a short summary: the project, the company, what is custom, and that the project is still in dry run. Going live happens only when the user explicitly asks, through `set_project_live`, which asks for confirmation.

## Apple App Store payouts

If the user also sells through the App Store: for the `.p8` key, call `get_apple_key_upload_link` first and give the user the panel link, so the key does not travel through chat. Use `save_apple_account` for the rest, then `check_apple_account`, `discover_apple_products` and `assign_apple_products`. Apple accounts also start in dry run; `set_apple_account_live` only on the user's explicit request. Send the key through chat only if the user says so.

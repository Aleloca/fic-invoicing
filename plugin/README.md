# fic-invoicing plugin for Claude Code

Connects Claude Code to the MCP server of your fic-invoicing instance (`/api/mcp`) and adds two skills:

- `setup-invoicing`: guided setup of invoicing for the app in the current repository.
- `fic-invoicing`: day-to-day use (projects, companies, invoices, Apple payouts).

## Install

```
/plugin marketplace add Aleloca/fic-invoicing
/plugin install fic-invoicing@fic-invoicing
```

Claude Code asks for the base URL of your instance (for example `https://invoices.example.com`). On the first tool call it opens the browser: sign in with the admin password and a second factor. Two-factor sign-in must be on in the panel.

## Validation notes

`claude plugin validate ./plugin` and `claude plugin validate .` (marketplace) pass, and accept `${user_config.fic_invoicing_url}` in the `url` of the server declared in `plugin.json`, so no separate `.mcp.json` is needed. The remaining warnings are about optional metadata (author, icon, privacy policy URL).

See the main README, section "Use it from Claude Code", for what the tools can do and how to revoke access.

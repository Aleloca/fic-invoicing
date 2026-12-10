/** Every action of the admin panel and the MCP tool that covers it (or why it is panel-only); checked by tests/unit/mcp-parity.test.ts. */
export type Parity = { tool: string } | { panelOnly: string };

const SIGN_IN = "sign-in happens in the browser";
const SECOND_FACTOR = "second-factor settings need a browser and must not be changeable with a token";

export const PARITY: Record<string, Parity> = {
  // actions.ts
  loginAction: { panelOnly: SIGN_IN },
  logoutAction: { panelOnly: SIGN_IN },
  createProjectAction: { tool: "create_project" },
  rotateApiKeyAction: { tool: "rotate_api_key" },
  connectAccountAction: { tool: "start_fic_connection" },
  reconnectAccountAction: { tool: "start_fic_connection" },
  disconnectAccountAction: { tool: "disconnect_fic_account" },
  removeAccountAction: { tool: "remove_fic_account" },
  renameAccountAction: { tool: "rename_fic_account" },
  removeCompanyAction: { tool: "remove_company" },
  selectCompanyAction: { tool: "select_project_company" },
  updateCompanyAction: { tool: "update_company" },
  updateProjectAction: { tool: "update_project" },
  retryInvoiceAction: { tool: "retry_invoice" },
  confirmNotInFicAction: { tool: "confirm_not_in_fic" },
  confirmProvisionalInvoiceAction: {
    panelOnly: "changing an issued invoice's amount is a deliberate human check; apps confirm through PATCH /api/v1/invoices/{id}",
  },
  deleteInvoiceAction: { tool: "delete_invoice" },
  retryAppleInvoiceAction: { tool: "retry_invoice" },
  deleteAppleInvoiceAction: { tool: "delete_invoice" },
  saveAppleAccountAction: { tool: "save_apple_account" },
  checkAppleAccountAction: { tool: "check_apple_account" },
  discoverAppleProductsAction: { tool: "discover_apple_products" },
  assignAppleProductsAction: { tool: "assign_apple_products" },
  issueAppleInvoiceAction: { tool: "issue_apple_invoice" },
  setAppleReportDismissedAction: { tool: "set_apple_report_dismissed" },
  removeAppleAccountAction: { tool: "remove_apple_account" },
  // security-actions.ts
  verifyCodeAction: { panelOnly: SIGN_IN },
  passkeyLoginOptionsAction: { panelOnly: SIGN_IN },
  passkeyLoginVerifyAction: { panelOnly: SIGN_IN },
  startTotpAction: { panelOnly: SECOND_FACTOR },
  cancelTotpAction: { panelOnly: SECOND_FACTOR },
  confirmTotpAction: { panelOnly: SECOND_FACTOR },
  disableTotpAction: { panelOnly: SECOND_FACTOR },
  passkeyRegisterOptionsAction: { panelOnly: SECOND_FACTOR },
  passkeyRegisterVerifyAction: { panelOnly: SECOND_FACTOR },
  renamePasskeyAction: { panelOnly: SECOND_FACTOR },
  removePasskeyAction: { panelOnly: SECOND_FACTOR },
  regenerateRecoveryAction: { panelOnly: SECOND_FACTOR },
  revokeGrantAction: { tool: "revoke_connected_app" },
  revokeAllGrantsAction: { tool: "revoke_connected_app" },
};

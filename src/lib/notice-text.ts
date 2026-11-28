/** Error codes the admin services throw as messages, with the readable text the panel shows for them. */
export const ERROR_NOTICES: Record<string, string> = {
  invalid_oauth_state: "The authorization link expired or is invalid. Start the connection again.",
  unknown_project: "Unknown project.",
  oauth_unknown_account: "That Fatture in Cloud account no longer exists here. Connect it again as a new account.",
  oauth_different_user:
    "You authorized a different Fatture in Cloud user from the one of this account. Reconnect with the same user, or connect the other user as a new account.",
  account_in_use: "This account still has companies used by projects or Apple accounts, or with invoices. Move them to another company first.",
  company_in_use: "This company is still used by projects or Apple accounts, or has invoices. Move them to another company first.",
  oauth_callback_failed: "Could not complete the Fatture in Cloud authorization. Check the server logs.",
  unknown_company: "Pick one of the listed companies.",
};

/** The readable text for a notice code; any other message is returned as it is. */
export function noticeText(message: string): string {
  return Object.hasOwn(ERROR_NOTICES, message) ? ERROR_NOTICES[message] : message;
}

import { ERROR_NOTICES } from "@/lib/notice-text";
import { Alert, Check, Info } from "./icons";

const NOTICES: Record<string, string> = {
  saved: "Settings saved.",
  connected: "Company connected. The project now uses its settings.",
  account_connected: "Fatture in Cloud account connected.",
  reconnected: "Fatture in Cloud account reconnected. Every project using it can issue invoices again.",
  disconnected: "Fatture in Cloud account disconnected. Its projects cannot issue invoices until it is reconnected.",
  account_removed: "Fatture in Cloud account removed.",
  company_removed: "Company removed.",
  apple_connected: "Apple account connected. The key works; new reports will show up here.",
  apple_saved: "Apple account saved.",
  apple_found: "New report found: check the amounts and issue the invoice.",
  apple_nothing_new: "No new report yet.",
  apple_products_saved: "Projects saved.",
  apple_products_found: "Apps and products loaded from App Store Connect.",
  apple_issued: "Invoice to Apple issued.",
  apple_failed: "Fatture in Cloud refused the invoice to Apple: see the error below, then retry or delete it.",
  apple_dismissed: "Report marked as invoiced elsewhere.",
  apple_restored: "Report ready to invoice again.",
  apple_removed: "Apple account removed.",
  retried: "Invoice retried.",
  deleted: "Invoice deleted. The row is kept with status Deleted, under the Deleted tab.",
  totp_removed: "Authenticator app removed.",
  passkey_removed: "Passkey removed.",
  app_revoked: "Access revoked.",
  apps_revoked: "Every connected app was disconnected.",
  recovery_used: "Signed in with a recovery code. It cannot be used again: generate new codes if few are left.",
  outcome_cleared: "Marked as not in Fatture in Cloud: the invoice can now be retried or deleted.",
  retry_failed: "The retry reached Fatture in Cloud, which returned an error: see the invoice row.",
};

const ERRORS = ERROR_NOTICES;

export function Notice({
  tone = "info",
  children,
  className = "",
}: {
  tone?: "info" | "ok" | "error" | "warn";
  children: React.ReactNode;
  className?: string;
}) {
  const icon = tone === "ok" ? <Check /> : tone === "info" ? <Info /> : <Alert />;
  return (
    <div className={`notice ${tone} ${className}`} role={tone === "error" ? "alert" : "status"}>
      {icon}
      <div>{children}</div>
    </div>
  );
}

export function Notices({ notice, error }: { notice?: string; error?: string }) {
  return (
    <>
      {notice && <Notice tone={notice === "retry_failed" || notice === "apple_failed" ? "warn" : "ok"}>{NOTICES[notice] ?? notice}</Notice>}
      {error && <Notice tone="error">{ERRORS[error] ?? error}</Notice>}
    </>
  );
}

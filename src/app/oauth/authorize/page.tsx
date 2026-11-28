import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { BrandMark } from "@/components/brand";
import { Notice } from "@/components/notices";
import { authorizeDecision } from "@/lib/oauth/authorize-request";
import { allowAction, denyAction } from "./consent-actions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Authorize app" };

type SearchParams = Record<string, string | string[] | undefined>;

function toParams(raw: SearchParams): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) params.append(key, v);
  }
  return params;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="login">
      <div className="login-brand">
        <Link href="/" className="name">
          <BrandMark size={64} className="login-mark" />
          fic-
          <br />
          invoicing
        </Link>
        <p>Italian e-invoices through Fatture in Cloud, for every app on this instance.</p>
      </div>
      <main className="login-form">{children}</main>
    </div>
  );
}

/** OAuth authorization endpoint: fresh sign-in, then consent. */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const decision = await authorizeDecision(toParams(await searchParams));

  if (decision.kind === "redirect" || decision.kind === "login") redirect(decision.url);

  if (decision.kind === "error") {
    return (
      <Shell>
        <div className="login-panel">
          <h1>Cannot authorize</h1>
          <Notice tone="error" className="inline">
            {decision.message}
          </Notice>
          <p className="hint">Nothing was shared with the app. Start the connection again from the app.</p>
        </div>
      </Shell>
    );
  }

  if (decision.kind === "needs_2fa") {
    return (
      <Shell>
        <div className="login-panel">
          <h1>Two-factor sign-in required</h1>
          <Notice tone="warn" className="inline">
            Turn on two-factor sign-in on the Security page first.
          </Notice>
          <p className="hint">Apps get access only after a sign-in with the password and a second factor.</p>
          <Link href="/admin/security" className="btn">
            Open the Security page
          </Link>
        </div>
      </Shell>
    );
  }

  const { request, query, clientHost, redirectHost } = decision;
  return (
    <Shell>
      <form action={allowAction}>
        <h1>Authorize app</h1>
        <p>
          <strong>{request.clientName}</strong> wants full access to this fic-invoicing instance: projects, Fatture in Cloud companies,
          invoices and App Store settings.
        </p>
        <dl className="consent-facts">
          <dt>Returns to</dt>
          <dd className="mono">{redirectHost}</dd>
          {clientHost && (
            <>
              <dt>App published by</dt>
              <dd className="mono">{clientHost}</dd>
            </>
          )}
        </dl>
        <p className="hint">Allow only apps you started yourself. You can revoke access later on the Security page.</p>
        <input type="hidden" name="query" value={query} />
        <div className="btn-row">
          <button type="submit" className="btn">
            Allow
          </button>
          <button type="submit" formAction={denyAction} className="btn secondary">
            Deny
          </button>
        </div>
      </form>
    </Shell>
  );
}

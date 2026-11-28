import type { Metadata } from "next";
import QRCode from "qrcode";
import { Notices } from "@/components/notices";
import { SectionHead } from "@/components/section-head";
import { factorState, pendingTotp } from "@/lib/admin-security";
import { dateTime } from "@/lib/format";
import { relyingParty } from "@/lib/passkeys";
import { listGrants } from "@/lib/oauth/grants";
import { prisma } from "@/lib/prisma";
import { removePasskeyAction, renamePasskeyAction, revokeAllGrantsAction, revokeGrantAction } from "../../security-actions";
import { AddPasskey, RecoveryCodes, TotpSection } from "./security-forms";
import { SubmitButton } from "@/components/submit-button";

/** CIMD client ids are URLs: show the host. Registered ones (dcr_...) are shortened. */
function clientLabel(clientId: string): string {
  try {
    return new URL(clientId).host;
  } catch {
    return clientId.length > 16 ? `${clientId.slice(0, 16)}…` : clientId;
  }
}

export const metadata: Metadata = { title: "Security" };

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ notice?: string }> }) {
  const { notice } = await searchParams;
  const [state, pending, passkeys, grants] = await Promise.all([
    factorState(),
    pendingTotp(),
    prisma.adminPasskey.findMany({ orderBy: { createdAt: "asc" } }),
    listGrants(),
  ]);
  const qr = pending ? await QRCode.toString(pending.uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" }) : null;
  const host = relyingParty().rpID;

  return (
    <>
      <div className="page-head">
        <h1>Security</h1>
        <p className="sub">
          {state.enabled
            ? "Two-factor sign-in is on: after the password, every sign-in asks for a passkey or a code from the authenticator app."
            : "Two-factor sign-in is off: the password alone opens the panel. Add a passkey or an authenticator app to turn it on."}
        </p>
      </div>
      <Notices notice={notice} />

      <section className="section">
        <SectionHead title="Passkeys" done={passkeys.length > 0}>
          Face ID, Touch ID, Windows Hello or a security key. They work only on {host}.
        </SectionHead>
        <div className="section-body">
          {passkeys.length > 0 && (
            <ul className="factor-list">
              {passkeys.map((p) => (
                <li key={p.id} className="factor-row">
                  <form action={renamePasskeyAction} className="rename-form">
                    <input type="hidden" name="id" value={p.id} />
                    <input type="text" name="name" defaultValue={p.name} aria-label="Passkey name" maxLength={80} required />
                    <SubmitButton className="btn small secondary">
                      Rename
                    </SubmitButton>
                  </form>
                  <span className="hint">
                    Added {dateTime(p.createdAt)}
                    {p.lastUsedAt ? ` · last used ${dateTime(p.lastUsedAt)}` : " · never used"}
                  </span>
                  <details className="confirm">
                    <summary className="btn small danger">Remove</summary>
                    <div className="confirm-box">
                      <p>
                        {passkeys.length === 1 && !state.totp
                          ? "This is the last second factor: two-factor sign-in turns off."
                          : "This passkey will no longer sign in."}
                      </p>
                      <form action={removePasskeyAction}>
                        <input type="hidden" name="id" value={p.id} />
                        <SubmitButton className="btn small danger solid">
                          Remove passkey
                        </SubmitButton>
                      </form>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          )}
          <AddPasskey suggestedName={passkeys.length === 0 ? "This device" : `Passkey ${passkeys.length + 1}`} />
        </div>
      </section>

      <section className="section">
        <SectionHead title="Authenticator app" done={state.totp}>
          A 6-digit code from 1Password, Google Authenticator, Authy or any app that supports TOTP.
        </SectionHead>
        <div className="section-body">
          <TotpSection
            enabled={state.totp}
            lastFactor={state.passkeys === 0}
            setup={pending && qr ? { qr, secret: pending.secret.replace(/(.{4})/g, "$1 ").trim() } : null}
          />
        </div>
      </section>

      {state.enabled && (
        <section className="section">
          <SectionHead title="Recovery codes">
            For when you have neither the passkey nor the phone. Each code works once.
          </SectionHead>
          <div className="section-body">
            <p>
              <strong>{state.recoveryLeft}</strong> of 10 codes left.
            </p>
            <RecoveryCodes />
          </div>
        </section>
      )}

      <section className="section">
        <SectionHead title="Connected apps" done={grants.length > 0}>
          Apps authorized to use this server, such as Claude Code. Revoking one signs it out at once. Changing any second factor above also disconnects every connected app.
        </SectionHead>
        <div className="section-body">
          {grants.length === 0 ? (
            <p className="hint">No app is connected. Claude Code connects here when you install the fic-invoicing plugin.</p>
          ) : (
            <ul className="factor-list">
              {grants.map((g) => (
                <li key={g.id} className="factor-row">
                  <span>
                    <strong>{g.clientName}</strong> <span className="hint">{clientLabel(g.clientId)}</span>
                  </span>
                  <span className="hint">
                    Connected {dateTime(g.createdAt)}
                    {g.lastUsedAt ? ` · last used ${dateTime(g.lastUsedAt)}` : " · never used"}
                  </span>
                  <form action={revokeGrantAction}>
                    <input type="hidden" name="grantId" value={g.id} />
                    <SubmitButton className="btn small danger">Revoke</SubmitButton>
                  </form>
                </li>
              ))}
            </ul>
          )}
          {grants.length > 1 && (
            <form action={revokeAllGrantsAction}>
              <SubmitButton className="btn small danger solid">Revoke all</SubmitButton>
            </form>
          )}
        </div>
      </section>
    </>
  );
}

import { ApiError } from "../errors";
import { buildAuthorizeUrl, listUserCompanies } from "../fic/client";
import { getFicAccess } from "../fic/tokens";
import { createOAuthState } from "../oauth-state";
import { prisma } from "../prisma";
import { wrapUpstream } from "./upstream";

export interface FicAccountSummary {
  id: string;
  label: string;
  status: "connected" | "disconnected" | "reconnect_required";
  lastError: string | null;
  companies: { id: string; name: string; ficCompanyId: number; projects: number }[];
}

export async function listFicAccounts(): Promise<FicAccountSummary[]> {
  const accounts = await prisma.ficAccount.findMany({
    orderBy: { createdAt: "asc" },
    include: {
      companies: {
        orderBy: { name: "asc" },
        select: { id: true, name: true, ficCompanyId: true, _count: { select: { projects: true } } },
      },
    },
  });
  return accounts.map((a) => ({
    id: a.id,
    label: a.label,
    status: a.needsReconnect ? "reconnect_required" : a.accessTokenEnc && a.refreshTokenEnc ? "connected" : "disconnected",
    lastError: a.lastError,
    companies: a.companies.map((c) => ({ id: c.id, name: c.name, ficCompanyId: c.ficCompanyId, projects: c._count.projects })),
  }));
}

/** The FIC companies the account's user can access, and which of them already exist here. */
export async function listAvailableCompanies(
  accountId: string,
): Promise<{ ficCompanyId: number; name: string; companyId: string | null }[]> {
  const token = await getFicAccess(accountId);
  const [available, known] = await Promise.all([
    wrapUpstream(() => listUserCompanies(token)),
    prisma.company.findMany({ where: { accountId }, select: { id: true, ficCompanyId: true } }),
  ]);
  return available.map((c) => ({
    ficCompanyId: c.id,
    name: c.name,
    companyId: known.find((k) => k.ficCompanyId === c.id)?.id ?? null,
  }));
}

/** The FIC authorization URL: for a new account, or (accountId) for an existing one, optionally returning to a project. */
export async function ficConnectUrl(opts: { projectId?: string; accountId?: string }): Promise<string> {
  const { accountId, projectId } = opts;
  if (accountId) await requireAccount(accountId, "oauth_unknown_account");
  return buildAuthorizeUrl(createOAuthState({ ...(accountId ? { accountId } : {}), ...(projectId ? { projectId } : {}) }));
}

async function requireAccount(id: string, message = "Unknown account."): Promise<void> {
  if (!(await prisma.ficAccount.findUnique({ where: { id }, select: { id: true } }))) {
    throw new ApiError(404, "not_found", message);
  }
}

export async function renameFicAccount(id: string, label: string): Promise<void> {
  const clean = label.trim().slice(0, 100);
  if (!clean) throw new ApiError(422, "validation_error", "label: required");
  await requireAccount(id);
  await prisma.ficAccount.update({ where: { id }, data: { label: clean } });
}

export async function disconnectFicAccount(id: string): Promise<void> {
  await requireAccount(id);
  await prisma.ficAccount.update({
    where: { id },
    data: { accessTokenEnc: null, refreshTokenEnc: null, tokenExpiresAt: null, needsReconnect: false, lastError: null },
  });
}

/** Removes an account and its companies, when no project or Apple account uses them and no invoice was issued from them. */
export async function removeFicAccount(id: string): Promise<void> {
  await requireAccount(id);
  const inUse = await prisma.company.count({
    where: { accountId: id, OR: [{ projects: { some: {} } }, { invoices: { some: {} } }, { appleAccounts: { some: {} } }] },
  });
  if (inUse > 0) throw new ApiError(409, "conflict", "account_in_use");
  await prisma.$transaction([
    prisma.company.deleteMany({ where: { accountId: id } }),
    prisma.ficAccount.delete({ where: { id } }),
  ]);
}

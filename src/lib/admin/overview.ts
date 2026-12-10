import pkg from "../../../package.json";
import { factorState } from "../admin-security";
import { prisma } from "../prisma";
import { listFicAccounts, type FicAccountSummary } from "./fic-accounts";
import { listProjects, type ProjectSummary } from "./projects";

export interface Overview {
  version: string;
  projects: ProjectSummary[];
  ficAccounts: FicAccountSummary[];
  failedInvoices: number;
  /** Provisional invoices whose amount has waited for confirmation more than 24 hours. */
  staleProvisionalInvoices: number;
  appleReportsReady: number;
  secondFactorEnabled: boolean;
}

/** What the admin home shows, in one call. */
export async function getOverview(): Promise<Overview> {
  const [projects, ficAccounts, failedInvoices, staleProvisionalInvoices, appleReportsReady, factors] = await Promise.all([
    listProjects(),
    listFicAccounts(),
    prisma.invoice.count({ where: { status: "FAILED" } }),
    prisma.invoice.count({ where: staleProvisionalWhere() }),
    prisma.appStoreReport.count({ where: { status: "READY", invoiceId: null } }),
    factorState(),
  ]);
  return {
    version: pkg.version,
    projects,
    ficAccounts,
    failedInvoices,
    staleProvisionalInvoices,
    appleReportsReady,
    secondFactorEnabled: factors.enabled,
  };
}

/** A provisional invoice still unconfirmed after this long needs a look: the app never sent its final amount. */
export const STALE_PROVISIONAL_MS = 24 * 60 * 60 * 1000;

export function staleProvisionalWhere(now: Date = new Date()) {
  return { status: "ISSUED" as const, provisional: true, createdAt: { lt: new Date(now.getTime() - STALE_PROVISIONAL_MS) } };
}

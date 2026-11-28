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
  appleReportsReady: number;
  secondFactorEnabled: boolean;
}

/** What the admin home shows, in one call. */
export async function getOverview(): Promise<Overview> {
  const [projects, ficAccounts, failedInvoices, appleReportsReady, factors] = await Promise.all([
    listProjects(),
    listFicAccounts(),
    prisma.invoice.count({ where: { status: "FAILED" } }),
    prisma.appStoreReport.count({ where: { status: "READY", invoiceId: null } }),
    factorState(),
  ]);
  return { version: pkg.version, projects, ficAccounts, failedInvoices, appleReportsReady, secondFactorEnabled: factors.enabled };
}

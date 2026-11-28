import { Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { parseStatementOverrides } from "../fiscal/statements";
import { prisma } from "../prisma";
import { loadLookups, type Lookups } from "../projects/lookups";
import { companySettingsSchema, parseOrThrow, statementsToDb, type CompanySettings } from "./schemas";

export interface CompanyDetail {
  id: string;
  name: string;
  accountId: string;
  accountLabel: string;
  settings: CompanySettings;
  projects: { id: string; name: string }[];
}

const unknownCompany = () => new ApiError(404, "not_found", "Unknown company.");

export async function getCompanyDetail(id: string): Promise<CompanyDetail> {
  const company = await prisma.company.findUnique({
    where: { id },
    include: {
      account: { select: { label: true } },
      projects: { select: { id: true, name: true }, orderBy: { name: "asc" } },
    },
  });
  if (!company) throw unknownCompany();
  return {
    id: company.id,
    name: company.name,
    accountId: company.accountId,
    accountLabel: company.account.label,
    settings: {
      fiscalRegime: company.fiscalRegime,
      vatTypeId: company.vatTypeId,
      nonTaxableVatTypeId: company.nonTaxableVatTypeId,
      paymentAccountId: company.paymentAccountId,
      paymentMethodId: company.paymentMethodId,
      numeration: company.numeration,
      itemCode: company.itemCode,
      eiPaymentMethod: company.eiPaymentMethod,
      stampDutyMode: company.stampDutyMode,
      stampDutyVatTypeId: company.stampDutyVatTypeId,
      sendToSdi: company.sendToSdi,
      fiscalStatements: parseStatementOverrides(company.fiscalStatements),
    },
    projects: company.projects,
  };
}

/** Partial: only the keys present in `input` change. */
export async function updateCompany(id: string, input: Partial<CompanySettings>): Promise<CompanyDetail> {
  const { fiscalStatements, ...data } = parseOrThrow(companySettingsSchema.partial(), input);
  if (!(await prisma.company.findUnique({ where: { id }, select: { id: true } }))) throw unknownCompany();
  await prisma.company.update({
    where: { id },
    data: {
      ...data,
      ...(fiscalStatements !== undefined
        ? { fiscalStatements: fiscalStatements === null ? Prisma.DbNull : statementsToDb(fiscalStatements) }
        : {}),
    },
  });
  return getCompanyDetail(id);
}

/** Removes a company row that no project or Apple account uses and no invoice was issued from. */
export async function removeCompany(id: string): Promise<void> {
  const company = await prisma.company.findUnique({
    where: { id },
    select: { _count: { select: { projects: true, invoices: true, appleAccounts: true } } },
  });
  if (!company) throw unknownCompany();
  const { projects, invoices, appleAccounts } = company._count;
  if (projects > 0 || invoices > 0 || appleAccounts > 0) throw new ApiError(409, "conflict", "company_in_use");
  await prisma.company.delete({ where: { id } });
}

/** The VAT types, payment accounts and methods of the company in Fatture in Cloud. */
export async function getFicOptions(companyId: string): Promise<Lookups> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, include: { account: true } });
  if (!company) throw unknownCompany();
  return loadLookups(company);
}

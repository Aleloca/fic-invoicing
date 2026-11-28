/** Typed inputs of the admin services, shared by the panel actions and the MCP tools. */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError } from "../errors";
import { CUSTOMER_CATEGORIES, FISCAL_REGIMES, STAMP_DUTY_MODES } from "../fiscal/types";

const positiveInt = z
  .number({ error: "Must be a positive integer" })
  .int("Must be a positive integer")
  .positive("Must be a positive integer");

export const optionalId = positiveInt.nullable();

/** A text where "" means "not set" (null). */
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable();

/** Overrides keep "" for an explicitly empty text, so it does not fall back to the company value. */
const overrideText = (max: number) => z.string().trim().max(max).nullable();

export const eiPaymentMethod = z
  .string()
  .trim()
  .regex(/^MP\d{2}$/, "Must be an SDI payment code like MP08");

const statements = z.partialRecord(z.enum(CUSTOMER_CATEGORIES), z.string().trim().max(2000, "Max 2000 characters")).nullable();

export const companySettingsSchema = z.object({
  fiscalRegime: z.enum(FISCAL_REGIMES),
  vatTypeId: optionalId,
  nonTaxableVatTypeId: optionalId,
  paymentAccountId: optionalId,
  paymentMethodId: optionalId,
  numeration: optionalText(20),
  itemCode: optionalText(50),
  eiPaymentMethod,
  stampDutyMode: z.enum(STAMP_DUTY_MODES),
  stampDutyVatTypeId: optionalId,
  sendToSdi: z.boolean(),
  fiscalStatements: statements,
}).strict();
export type CompanySettings = z.infer<typeof companySettingsSchema>;

export const projectOverridesSchema = z.object({
  vatTypeId: optionalId,
  nonTaxableVatTypeId: optionalId,
  paymentAccountId: optionalId,
  paymentMethodId: optionalId,
  numeration: overrideText(20),
  itemCode: overrideText(50),
  eiPaymentMethod: eiPaymentMethod.nullable(),
  stampDutyMode: z.enum(STAMP_DUTY_MODES).nullable(),
  stampDutyVatTypeId: optionalId,
  sendToSdi: z.boolean().nullable(),
}).strict();
export type ProjectOverrides = z.infer<typeof projectOverridesSchema>;

export const projectUpdateSchema = z.object({
  name: z.string().trim().min(1, "required, max 100 characters").max(100, "required, max 100 characters").optional(),
  active: z.boolean().optional(),
  overrides: projectOverridesSchema.partial().optional(),
  fiscalStatements: statements.optional(),
}).strict();
export type ProjectUpdate = z.infer<typeof projectUpdateSchema>;

/** "path: message; path: message", as the panel shows it. */
export function issuesMessage(error: z.ZodError, stripPrefix?: string): string {
  return error.issues
    .map((i) => {
      const path = i.path.join(".");
      return `${stripPrefix && path.startsWith(stripPrefix) ? path.slice(stripPrefix.length) : path}: ${i.message}`;
    })
    .join("; ");
}

export function parseOrThrow<T extends z.ZodType>(schema: T, input: unknown, stripPrefix?: string): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ApiError(422, "validation_error", issuesMessage(parsed.error, stripPrefix));
  return parsed.data;
}

/** Per-category statement texts for a JSON column; empty texts are left out, nothing left (or null) is SQL NULL. */
export function statementsToDb(
  value: Partial<Record<string, string>> | null,
): Prisma.InputJsonObject | typeof Prisma.DbNull {
  const kept: Record<string, string> = {};
  for (const [category, text] of Object.entries(value ?? {})) {
    const trimmed = text?.trim();
    if (trimmed) kept[category] = trimmed;
  }
  return Object.keys(kept).length > 0 ? kept : Prisma.DbNull;
}

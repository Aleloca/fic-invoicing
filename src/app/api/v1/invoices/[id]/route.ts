import { authenticateProject } from "@/lib/auth";
import { ApiError, withErrors } from "@/lib/errors";
import { confirmInvoiceSchema, formatZodIssues } from "@/lib/invoices/schema";
import { toInvoiceDto } from "@/lib/invoices/serialize";
import { confirmProvisionalInvoice, findProjectInvoice } from "@/lib/invoices/service";

export const dynamic = "force-dynamic";

export const GET = withErrors(
  async (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> => {
    const project = await authenticateProject(request);
    const { id } = await context.params;
    return Response.json(toInvoiceDto(await findProjectInvoice(project.id, id)));
  },
);

/** Confirms a provisional invoice, changing its amount in Fatture in Cloud first when given. */
export const PATCH = withErrors(
  async (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> => {
    const project = await authenticateProject(request);
    const { id } = await context.params;
    let json: unknown;
    try {
      json = await request.json();
    } catch {
      throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
    }
    const parsed = confirmInvoiceSchema.safeParse(json);
    if (!parsed.success) {
      throw new ApiError(422, "validation_error", "Invalid request body", formatZodIssues(parsed.error));
    }
    return Response.json(toInvoiceDto(await confirmProvisionalInvoice(project, id, parsed.data)));
  },
);

"use server";

import { redirect } from "next/navigation";
import {
  AuthorizeError,
  authorizePath,
  clientRedirect,
  errorRedirect,
  loginUrl,
  parseAuthorizeRequest,
  type AuthorizeRequest,
} from "@/lib/oauth/authorize-request";
import { factorState } from "@/lib/admin-security";
import { consumeFreshSignIn, hasFreshSignIn } from "@/lib/oauth/fresh-auth";
import { issueCode } from "@/lib/oauth/grants";

/**
 * The authorization request of the consent form, parsed again from its hidden `query`, with the same
 * checks as the page. A request the page would not have shown the consent for goes back to the page,
 * which tells why; a redirectable error goes to the client.
 */
async function consentRequest(formData: FormData): Promise<{ request: AuthorizeRequest; next: string }> {
  const params = new URLSearchParams(String(formData.get("query") ?? ""));
  const next = authorizePath(params);
  let request: AuthorizeRequest;
  try {
    request = await parseAuthorizeRequest(params);
  } catch (error) {
    if (!(error instanceof AuthorizeError)) throw error;
    redirect(error.redirectable ? errorRedirect(error) : next);
  }
  if (!(await factorState()).enabled) redirect(next);
  if (!(await hasFreshSignIn(next))) redirect(loginUrl(next));
  return { request, next };
}

export async function allowAction(formData: FormData): Promise<void> {
  const { request } = await consentRequest(formData);
  const code = await issueCode({
    clientId: request.clientId,
    clientName: request.clientName,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
  });
  await consumeFreshSignIn();
  redirect(clientRedirect(request.redirectUri, { code, state: request.state }));
}

export async function denyAction(formData: FormData): Promise<void> {
  const { request } = await consentRequest(formData);
  await consumeFreshSignIn();
  redirect(clientRedirect(request.redirectUri, { error: "access_denied", error_description: "The request was denied", state: request.state }));
}

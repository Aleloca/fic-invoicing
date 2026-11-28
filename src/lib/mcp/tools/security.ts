import { z } from "zod";
import { factorState, listPasskeySummaries } from "../../admin-security";
import { listGrants, revokeGrant } from "../../oauth/grants";
import { defineTool, type ToolDef } from "../define";

export const tools: ToolDef[] = [
  defineTool({
    name: "get_security_status",
    title: "Get security status",
    description:
      "Second-factor state (passkey names, authenticator on/off, recovery codes left; never secrets) and the connected apps " +
      "(OAuth grants) that can use this server, with last use. Second-factor settings can only be changed in the panel.",
    input: {},
    kind: "read",
    run: async () => {
      const [state, passkeys, connectedApps] = await Promise.all([
        factorState(),
        listPasskeySummaries(),
        listGrants(),
      ]);
      return {
        factors: {
          secondFactorRequired: state.enabled,
          authenticator: state.totp,
          passkeys,
          recoveryCodesLeft: state.recoveryLeft,
        },
        connectedApps,
      };
    },
  }),
  defineTool({
    name: "revoke_connected_app",
    title: "Revoke connected app",
    description:
      "Revokes a connected app (grantId from get_security_status): it can no longer use this server. Revoking the grant " +
      "of the current session makes the next call fail with 401.",
    input: { grantId: z.string().min(1).describe("Grant id (from get_security_status connectedApps)") },
    kind: "confirm",
    run: async ({ grantId }) => {
      await revokeGrant(grantId);
      return { ok: true };
    },
  }),
];

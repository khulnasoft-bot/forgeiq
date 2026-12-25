import { authorize } from "@/lib/forgeiq";
import { acceptInvitation } from "@/lib/forgeiq/services/organizations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const acceptInvitationSchema = z.object({
  inviteToken: z.string().min(1),
});

export const dynamic = "force-dynamic";

export const POST = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "organization:read");
  const input = await parseJsonBody(request, acceptInvitationSchema);
  const result = await acceptInvitation(principal, input.inviteToken);
  return jsonSuccess(result, {});
});

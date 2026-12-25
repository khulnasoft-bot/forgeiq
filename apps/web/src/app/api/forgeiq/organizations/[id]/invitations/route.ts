import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { listInvitations, revokeInvitation } from "@/lib/forgeiq/services/organizations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const revokeInvitationSchema = z.object({
  invitationId: z.string().min(1),
});

function organizationIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("organizations");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "members:read");
  const invitations = await listInvitations(principal);
  return jsonSuccess({ invitations }, {});
});

export const POST = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "members:manage");
  const organizationId = organizationIdFromUrl(url);
  if (!organizationId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Organization was not found.");
  }
  const input = await parseJsonBody(request, revokeInvitationSchema);
  await revokeInvitation(principal, input.invitationId);
  return jsonSuccess({ ok: true }, {});
});

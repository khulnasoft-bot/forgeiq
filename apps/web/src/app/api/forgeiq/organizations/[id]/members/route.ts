import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { listMembers, inviteMember, updateMemberRole, removeMember } from "@/lib/forgeiq/services/organizations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const inviteMemberSchema = z.object({
  email: z.string().trim().email(),
  role: z.enum(["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]),
  expiresInDays: z.number().int().min(1).max(30).optional(),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]),
});

function organizationIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("organizations");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

function memberUserIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("members");
  if (index === -1 || index - 1 < 0 || index + 1 >= segments.length) return null;
  // segments: [..., "organizations", orgId, "members", userId]
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "members:read");
  const members = await listMembers(principal);
  return jsonSuccess({ members }, {});
});

export const POST = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "members:manage");
  const organizationId = organizationIdFromUrl(url);
  if (!organizationId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Organization was not found.");
  }
  const input = await parseJsonBody(request, inviteMemberSchema);
  const invitation = await inviteMember(principal, input);
  return jsonSuccess({ invitation }, {}, 201);
});

export const PATCH = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "members:manage");
  const userId = memberUserIdFromUrl(url);
  if (!userId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Member was not found.");
  }
  const input = await parseJsonBody(request, updateMemberRoleSchema);
  await updateMemberRole(principal, userId, input.role);
  return jsonSuccess({ ok: true }, {});
});

export const DELETE = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "members:manage");
  const userId = memberUserIdFromUrl(url);
  if (!userId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Member was not found.");
  }
  await removeMember(principal, userId);
  return jsonSuccess({ ok: true }, {});
});

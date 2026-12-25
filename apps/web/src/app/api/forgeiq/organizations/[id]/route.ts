import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { getOrganization, updateOrganization } from "@/lib/forgeiq/services/organizations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const updateOrganizationSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  billingEmail: z.string().email().optional().nullable(),
  securityContact: z.string().trim().max(200).optional().nullable(),
  region: z.string().trim().min(2).max(32).optional(),
  dataRetentionDays: z.number().int().min(1).max(3650).optional(),
  aiReviewOptIn: z.boolean().optional(),
  plan: z.string().trim().min(2).max(40).optional(),
});

function organizationIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("organizations");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "organization:read");
  const organizationId = organizationIdFromUrl(url);
  if (!organizationId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Organization was not found.");
  }
  const organization = await getOrganization(principal, organizationId);
  return jsonSuccess({ organization }, {});
});

export const PATCH = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "organization:manage");
  const organizationId = organizationIdFromUrl(url);
  if (!organizationId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Organization was not found.");
  }
  const input = await parseJsonBody(request, updateOrganizationSchema);
  const organization = await updateOrganization(principal, input);
  return jsonSuccess({ organization }, {});
});

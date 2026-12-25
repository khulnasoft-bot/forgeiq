import { authorize } from "@/lib/forgeiq";
import { listOrganizationsForPrincipal, createOrganization } from "@/lib/forgeiq/services/organizations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const createOrganizationSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().min(2).max(60).optional(),
  billingEmail: z.string().email().optional().nullable(),
  securityContact: z.string().trim().max(200).optional().nullable(),
  region: z.string().trim().min(2).max(32).optional(),
  dataRetentionDays: z.number().int().min(1).max(3650).optional(),
});

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "organization:read");
  const organizations = await listOrganizationsForPrincipal(principal);
  return jsonSuccess({ organizations }, {});
});

export const POST = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "organization:manage");
  const input = await parseJsonBody(request, createOrganizationSchema);
  const organization = await createOrganization(principal, input);
  return jsonSuccess({ organization }, {}, 201);
});

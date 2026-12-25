import { authorize, getSecurityOverview } from "@/lib/forgeiq";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "security:read");
  const overview = await getSecurityOverview(principal.organizationId ?? null);
  return jsonSuccess(overview, {});
});

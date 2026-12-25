import { authorize, getLiveDashboard } from "@/lib/forgeiq";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "dashboard:read");
  const dashboard = await getLiveDashboard(principal.organizationId ?? null);
  return jsonSuccess(dashboard, {});
});

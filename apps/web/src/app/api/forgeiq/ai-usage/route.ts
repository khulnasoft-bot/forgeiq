import { authorize } from "@/lib/forgeiq";
import { getAiUsageOverview } from "@/lib/forgeiq/services/ai-usage";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "usage:read");
  const overview = await getAiUsageOverview(principal);
  return jsonSuccess({ aiUsage: overview }, {});
});

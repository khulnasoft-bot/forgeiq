import { authorize } from "@/lib/forgeiq";
import { listReviewRuns } from "@/lib/forgeiq/services/reviews";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "reviews:read");
  const runs = await listReviewRuns(principal);
  return jsonSuccess({ reviewRuns: runs }, {});
});

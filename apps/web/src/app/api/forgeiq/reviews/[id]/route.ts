import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { getPullRequestReview } from "@/lib/forgeiq/services/reviews";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

function pullRequestIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("reviews");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "reviews:read");
  const pullRequestId = pullRequestIdFromUrl(url);
  if (!pullRequestId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Pull request review was not found.");
  }
  const detail = await getPullRequestReview(principal, pullRequestId);
  if (!detail) throw new ForgeIQServiceError("NOT_FOUND", "Pull request review was not found.");
  return jsonSuccess({ detail }, {});
});

import { authorize } from "@/lib/forgeiq";
import { listPullRequests } from "@/lib/forgeiq/services/reviews";
import { jsonSuccess, parsePagination, parseQuery, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const querySchema = z.object({
  repository: z.string().trim().max(200).optional(),
  state: z.enum(["open", "draft", "merged", "closed"]).optional(),
  q: z.string().trim().max(200).optional(),
});

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "reviews:read");
  const query = parseQuery(url, querySchema);
  const pagination = parsePagination(url.searchParams, { defaultLimit: 25, maxLimit: 100 });
  const { pullRequests, total } = await listPullRequests(principal, {
    repository: query.repository,
    state: query.state,
    search: query.q,
    limit: pagination.limit,
    offset: pagination.offset,
  });
  return jsonSuccess({ pullRequests }, { pagination: { page: pagination.page, limit: pagination.limit, total, totalPages: pagination.totalPages(total) } });
});

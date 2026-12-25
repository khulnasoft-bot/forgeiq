import { authorize, getQueueOverview, listQueueJobs } from "@/lib/forgeiq";
import { jsonSuccess, parsePagination, parseQuery, routeHandler } from "@/lib/forgeiq/http";
import { queueQuerySchema } from "@/lib/forgeiq/schemas";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "queue:read");
  const query = parseQuery(url, queueQuerySchema);
  const pagination = parsePagination(url.searchParams, { defaultLimit: 25 });
  const [overview, jobs] = await Promise.all([
    getQueueOverview({ organizationId: principal.organizationId ?? null }),
    listQueueJobs({
      state: query.state,
      repository: query.repository,
      search: query.q,
      limit: pagination.limit,
      offset: pagination.offset,
      organizationId: principal.organizationId ?? null,
    }),
  ]);
  return jsonSuccess(
    { overview, jobs: jobs.jobs },
    { pagination: { page: pagination.page, limit: pagination.limit, total: jobs.total, totalPages: pagination.totalPages(jobs.total) } }
  );
});

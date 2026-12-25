import { authorize, listRemediationJobs } from "@/lib/forgeiq";
import { jsonSuccess, parsePagination, parseQuery, routeHandler } from "@/lib/forgeiq/http";
import { remediationJobsQuerySchema } from "@/lib/forgeiq/schemas";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "remediation:read");
  const query = parseQuery(url, remediationJobsQuerySchema);
  const pagination = parsePagination(url.searchParams);
  const { jobs, total } = await listRemediationJobs({
    state: query.state,
    repository: query.repository,
    action: query.action,
    search: query.q,
    limit: pagination.limit,
    offset: pagination.offset,
    organizationId: principal.organizationId ?? null,
  });
  return jsonSuccess(
    { jobs },
    { pagination: { page: pagination.page, limit: pagination.limit, total, totalPages: pagination.totalPages(total) } }
  );
});

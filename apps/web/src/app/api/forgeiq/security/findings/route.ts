import { authorize, listSecurityFindings } from "@/lib/forgeiq";
import { jsonSuccess, parsePagination, parseQuery, routeHandler } from "@/lib/forgeiq/http";
import { securityFindingsQuerySchema } from "@/lib/forgeiq/schemas";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "security:read");
  const query = parseQuery(url, securityFindingsQuerySchema);
  const pagination = parsePagination(url.searchParams);
  const { findings, total } = await listSecurityFindings({
    severity: query.severity,
    status: query.status,
    category: query.category,
    provider: query.provider,
    repository: query.repository,
    search: query.q,
    firstDetectedFrom: query.from,
    firstDetectedTo: query.to,
    sort: query.sort,
    direction: query.direction,
    limit: pagination.limit,
    offset: pagination.offset,
    organizationId: principal.organizationId ?? null,
  });
  return jsonSuccess(
    { findings },
    { pagination: { page: pagination.page, limit: pagination.limit, total, totalPages: pagination.totalPages(total) } }
  );
});

import { authorize } from "@/lib/forgeiq";
import { jsonSuccess, parsePagination, parseQuery, routeHandler } from "@/lib/forgeiq/http";
import { auditQuerySchema } from "@/lib/forgeiq/schemas";
import { listAuditActivity } from "@/lib/forgeiq/services/audit";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "audit:read");
  const query = parseQuery(url, auditQuerySchema);
  const pagination = parsePagination(url.searchParams, { defaultLimit: 50 });
  const { events, total, sources } = await listAuditActivity({
    repository: query.repository,
    action: query.action,
    limit: pagination.limit,
    offset: pagination.offset,
    organizationId: principal.organizationId ?? null,
  });
  return jsonSuccess(
    { events, sources },
    { pagination: { page: pagination.page, limit: pagination.limit, total, totalPages: pagination.totalPages(total) } }
  );
});

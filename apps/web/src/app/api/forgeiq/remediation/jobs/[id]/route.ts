import { authorize, getRemediationJob } from "@/lib/forgeiq";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return routeHandler(async ({ request: req }) => {
    const principal = await authorize(req, "remediation:read");
    const { id } = await context.params;
    const job = await getRemediationJob(id, principal.organizationId ?? null);
    return jsonSuccess(job, {});
  })(request);
}

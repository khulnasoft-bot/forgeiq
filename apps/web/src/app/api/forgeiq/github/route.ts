import { authorize } from "@/lib/forgeiq";
import { getInstallationStatus } from "@/lib/forgeiq/services/installations";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "github:read");
  const status = await getInstallationStatus(principal);
  return jsonSuccess({ github: status }, {});
});

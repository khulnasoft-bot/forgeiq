import { authorize } from "@/lib/forgeiq";
import { listInstallations, listRepositoriesForPrincipal } from "@/lib/forgeiq/services/installations";
import { jsonSuccess, routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

export const GET = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "github:read");
  const [installations, repositories] = await Promise.all([
    listInstallations(principal),
    listRepositoriesForPrincipal(principal),
  ]);
  return jsonSuccess({ installations, repositories }, {});
});

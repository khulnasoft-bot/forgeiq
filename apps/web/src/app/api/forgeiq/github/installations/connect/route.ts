import { authorize } from "@/lib/forgeiq";
import { completeInstallationCallback } from "@/lib/forgeiq/services/installations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const connectInstallationSchema = z.object({
  githubInstallationId: z.number().int().positive(),
  state: z.string().min(1),
});

export const dynamic = "force-dynamic";

export const POST = routeHandler(async ({ request }) => {
  const principal = await authorize(request, "github:manage");
  const input = await parseJsonBody(request, connectInstallationSchema);
  const installation = await completeInstallationCallback(principal, input);
  return jsonSuccess({ installation }, {});
});

import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { setRepositorySelected } from "@/lib/forgeiq/services/installations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const selectSchema = z.object({ selected: z.boolean() });

function repositoryIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("repositories");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const POST = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "github:manage");
  const repositoryId = repositoryIdFromUrl(url);
  if (!repositoryId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Repository was not found.");
  }
  const body = await parseJsonBody(request, selectSchema);
  const repository = await setRepositorySelected(principal, repositoryId, body.selected);
  return jsonSuccess({ repository }, {});
});

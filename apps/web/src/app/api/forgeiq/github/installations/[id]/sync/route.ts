import { authorize } from "@/lib/forgeiq";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { syncInstallationRepositories } from "@/lib/forgeiq/services/installations";
import { jsonSuccess, parseJsonBody, routeHandler } from "@/lib/forgeiq/http";
import { z } from "zod";

const syncSchema = z.object({});

function installationIdFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("installations");
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] ?? null;
}

export const dynamic = "force-dynamic";

export const POST = routeHandler(async ({ request, url }) => {
  const principal = await authorize(request, "github:manage");
  const installationRecordId = installationIdFromUrl(url);
  if (!installationRecordId) {
    throw new ForgeIQServiceError("NOT_FOUND", "Installation was not found.");
  }
  await parseJsonBody(request, syncSchema);
  const repositories = await syncInstallationRepositories(principal, installationRecordId);
  return jsonSuccess({ repositories }, {});
});

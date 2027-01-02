import { after } from "next/server";
import { handleHostedWebhookRoute } from "@/lib/forgeiq/github-app-hosted";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request): Promise<Response> {
  return handleHostedWebhookRoute(request, (task) => after(task));
}

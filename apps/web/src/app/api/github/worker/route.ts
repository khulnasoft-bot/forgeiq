import { handleHostedWorkerRoute } from "@/lib/forgeiq/github-app-hosted";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  return handleHostedWorkerRoute(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleHostedWorkerRoute(request);
}

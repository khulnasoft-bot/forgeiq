import { NextResponse } from "next/server";
import { z } from "zod";
import { authorize, tryAuthorizeRead } from "@/lib/forgeiq";
import { isExplicitDemoMode } from "@/lib/forgeiq/config";
import { demoForgeIQApi } from "@/lib/forgeiq-api/demo/client";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";

const requestSchema = z.object({
  pullRequestId: z.string().min(1).max(80),
  findingId: z.string().min(1).max(120).nullable().optional(),
  question: z.string().trim().min(2, "Ask a question first").max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(8000),
      })
    )
    .max(20)
    .optional(),
});

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  // The assistant is an opt-in, user-facing AI feature. Require authentication
  // and fail closed when the production backend cannot serve it.
  const principal = await tryAuthorizeRead(request, "assistant:use");
  if (!principal) {
    return NextResponse.json(
      { error: { code: "AUTH_NOT_CONFIGURED", message: "Authentication is required to use the assistant.", requestId: "" } },
      { status: 503 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid assistant request." },
      { status: 400 }
    );
  }

  const { pullRequestId, findingId, question, history } = parsed.data;

  // Demo mode is explicit only; it never silently replaces a live backend.
  if (isExplicitDemoMode()) {
    const response = await demoForgeIQApi.answerAssistant({
      pullRequestId,
      findingId: findingId ?? null,
      question,
      history: history ?? [],
    });
    return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
  }

  throw new ForgeIQServiceError(
    "SERVICE_UNAVAILABLE",
    "The review assistant is not backed by a live AI endpoint yet."
  );
}

import type { ReviewModelCallUsage, ReviewModelUsageSummary } from "@forgeiq/contracts";
import type { ReviewSpecialist } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Extract trustworthy provider metadata without treating model-authored fields as telemetry. */
export function readModelUsage(raw: unknown, specialist: ReviewSpecialist): ReviewModelCallUsage | null {
  if (!isRecord(raw) || typeof raw.provider !== "string" || typeof raw.model !== "string") return null;
  const usage = isRecord(raw.usage) ? raw.usage : {};
  const inputTokens = nonNegativeInteger(usage.inputTokens);
  const outputTokens = nonNegativeInteger(usage.outputTokens);
  const totalTokens = nonNegativeInteger(usage.totalTokens) || inputTokens + outputTokens;
  const latencyMs = nonNegativeInteger(raw.latencyMs);
  const estimatedCostUsd = typeof raw.estimatedCostUsd === "number" && Number.isFinite(raw.estimatedCostUsd) && raw.estimatedCostUsd >= 0
    ? raw.estimatedCostUsd
    : null;
  return {
    specialist,
    provider: raw.provider.slice(0, 80),
    model: raw.model.slice(0, 120),
    inputTokens,
    outputTokens,
    totalTokens,
    latencyMs,
    estimatedCostUsd,
    requestId: typeof raw.requestId === "string" ? raw.requestId.slice(0, 200) : null
  };
}

export function summarizeModelUsage(calls: ReviewModelCallUsage[]): ReviewModelUsageSummary | null {
  if (calls.length === 0) return null;
  return {
    providerCalls: calls.length,
    inputTokens: calls.reduce((total, call) => total + call.inputTokens, 0),
    outputTokens: calls.reduce((total, call) => total + call.outputTokens, 0),
    totalTokens: calls.reduce((total, call) => total + call.totalTokens, 0),
    latencyMs: calls.reduce((total, call) => total + call.latencyMs, 0),
    estimatedCostUsd: calls.every((call) => call.estimatedCostUsd !== null)
      ? calls.reduce((total, call) => total + (call.estimatedCostUsd ?? 0), 0)
      : null,
    calls
  };
}

export function responseFindings(raw: unknown): unknown {
  return isRecord(raw) && Object.hasOwn(raw, "provider") && Object.hasOwn(raw, "model") && Object.hasOwn(raw, "findings") ? raw.findings : raw;
}

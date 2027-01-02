import { AnthropicReviewProvider } from "./anthropic-provider.js";
import { GeminiReviewProvider } from "./gemini-provider.js";
import { OpenAICompatibleReviewProvider } from "./openai-provider.js";
import { OpenAIResponsesReviewProvider } from "./openai-responses-provider.js";
import type { ReviewBudget, ReviewModelProvider, ReviewSpecialist } from "./types.js";

export type WorkerAiProviderKind = "openai-compatible" | "openai-responses" | "anthropic" | "gemini";

const PROVIDER_KINDS: readonly WorkerAiProviderKind[] = ["openai-compatible", "openai-responses", "anthropic", "gemini"];
const SPECIALISTS: readonly ReviewSpecialist[] = ["security", "correctness", "reliability", "performance", "testing"];

export interface WorkerAiReviewConfig {
  provider: WorkerAiProviderKind;
  model: string;
  /** Name of the environment variable (or mounted secret) holding the API key. */
  apiKeyEnv: string;
  baseUrl?: string;
  maxModelCalls: number;
  specialists?: ReviewSpecialist[];
  timeoutMs: number;
  maxRetries: number;
  maxOutputTokens: number;
  structuredOutput: "json_schema" | "json_object";
  budget: Required<ReviewBudget>;
}

function environmentInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number
): number {
  const raw = environment[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function parsePositiveInteger(raw: string | undefined, fallback: number, label: string, max: number): number {
  if (raw === undefined || !raw.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${label} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function parseEnabledFlag(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.FORGEIQ_WORKER_AI_REVIEW?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  throw new Error("FORGEIQ_WORKER_AI_REVIEW must be true, false, 1, or 0.");
}

/**
 * Loads the opt-in hosted AI review policy. When disabled (the default) the worker
 * keeps its deterministic-only behavior and no model credentials are required.
 * API keys are referenced by environment-variable name only; values are resolved
 * through the secret manager at startup and are never stored in this config.
 */
export function loadWorkerAiReviewConfig(environment: NodeJS.ProcessEnv = process.env): WorkerAiReviewConfig | undefined {
  if (!parseEnabledFlag(environment)) return undefined;

  const providerRaw = environment.FORGEIQ_WORKER_AI_PROVIDER?.trim() || "openai-compatible";
  if (!PROVIDER_KINDS.includes(providerRaw as WorkerAiProviderKind)) {
    throw new Error(`FORGEIQ_WORKER_AI_PROVIDER must be one of: ${PROVIDER_KINDS.join(", ")}.`);
  }
  const provider = providerRaw as WorkerAiProviderKind;

  const model = environment.FORGEIQ_WORKER_AI_MODEL?.trim();
  if (!model) throw new Error("FORGEIQ_WORKER_AI_MODEL is required when FORGEIQ_WORKER_AI_REVIEW is enabled.");

  const defaultApiKeyEnv = provider === "anthropic"
    ? "ANTHROPIC_API_KEY"
    : provider === "gemini"
      ? "GEMINI_API_KEY"
      : "OPENAI_API_KEY";
  const apiKeyEnv = environment.FORGEIQ_WORKER_AI_API_KEY_ENV?.trim() || defaultApiKeyEnv;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error("FORGEIQ_WORKER_AI_API_KEY_ENV must be a valid environment variable name.");
  }

  const baseUrl = environment.FORGEIQ_WORKER_AI_BASE_URL?.trim();
  const structuredOutputRaw = environment.FORGEIQ_WORKER_AI_STRUCTURED_OUTPUT?.trim() || "json_schema";
  if (structuredOutputRaw !== "json_schema" && structuredOutputRaw !== "json_object") {
    throw new Error("FORGEIQ_WORKER_AI_STRUCTURED_OUTPUT must be json_schema or json_object.");
  }

  let specialists: ReviewSpecialist[] | undefined;
  const specialistsRaw = environment.FORGEIQ_WORKER_AI_SPECIALISTS?.trim();
  if (specialistsRaw) {
    const parsed = specialistsRaw.split(",").map((entry) => entry.trim()).filter(Boolean);
    for (const entry of parsed) {
      if (!SPECIALISTS.includes(entry as ReviewSpecialist)) {
        throw new Error(`FORGEIQ_WORKER_AI_SPECIALISTS entries must be one of: ${SPECIALISTS.join(", ")}.`);
      }
    }
    specialists = [...new Set(parsed as ReviewSpecialist[])];
    if (specialists.length === 0) specialists = undefined;
  }

  const timeoutMs = environmentInteger(environment, "FORGEIQ_WORKER_AI_TIMEOUT_MS", 45_000, 1_000, 180_000);
  const maxRetries = environmentInteger(environment, "FORGEIQ_WORKER_AI_MAX_RETRIES", 2, 0, 5);
  const maxOutputTokens = environmentInteger(environment, "FORGEIQ_WORKER_AI_MAX_OUTPUT_TOKENS", 2_500, 128, 16_000);

  return {
    provider,
    model,
    apiKeyEnv,
    ...(baseUrl ? { baseUrl } : {}),
    maxModelCalls: environmentInteger(environment, "FORGEIQ_WORKER_AI_MAX_MODEL_CALLS", 5, 1, 5),
    ...(specialists ? { specialists } : {}),
    timeoutMs,
    maxRetries,
    maxOutputTokens,
    structuredOutput: structuredOutputRaw,
    budget: {
      maxChangedFiles: parsePositiveInteger(environment.FORGEIQ_MAX_AI_FILES, 20, "FORGEIQ_MAX_AI_FILES", 1_000),
      maxRelatedContextFiles: parsePositiveInteger(environment.FORGEIQ_MAX_AI_CONTEXT_FILES, 40, "FORGEIQ_MAX_AI_CONTEXT_FILES", 10_000),
      maxInputCharacters: parsePositiveInteger(environment.FORGEIQ_MAX_AI_INPUT_CHARS, 400_000, "FORGEIQ_MAX_AI_INPUT_CHARS", 50_000_000)
    }
  };
}

/**
 * Constructs the configured review provider. The API key is supplied by the caller
 * (resolved through the secret manager); it is never logged or persisted here.
 */
export function createWorkerReviewProvider(config: WorkerAiReviewConfig, apiKey: string): ReviewModelProvider {
  const common = {
    apiKey,
    model: config.model,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    maxOutputTokens: config.maxOutputTokens
  };
  switch (config.provider) {
    case "openai-responses":
      return new OpenAIResponsesReviewProvider({ ...common, structuredOutput: config.structuredOutput });
    case "anthropic":
      return new AnthropicReviewProvider(common);
    case "gemini":
      return new GeminiReviewProvider(common);
    default:
      return new OpenAICompatibleReviewProvider({ ...common, structuredOutput: config.structuredOutput });
  }
}

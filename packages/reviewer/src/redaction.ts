/** Best-effort source redaction applied before any source is sent to an external model. */
export function redactSecretsFromSource(source: string): string {
  let safe = source;

  // Common credential-bearing assignments and object properties.
  safe = safe.replace(
    /(\b[A-Za-z0-9_$-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|private[_-]?key)[A-Za-z0-9_$-]*\b\s*[:=]\s*)(["'`])([^"'`\r\n]{6,})\2/gi,
    (_match, prefix: string, quote: string) => `${prefix}${quote}[REDACTED]${quote}`
  );

  // Common provider token formats accidentally committed as literals.
  safe = safe.replace(/\b(?:sk_live_|sk_test_|sk-|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
  safe = safe.replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
  safe = safe.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
  return safe;
}

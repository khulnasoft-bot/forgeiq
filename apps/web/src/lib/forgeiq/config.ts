export type PlatformAuthMode = "local-dev" | "identity-provider" | "unconfigured";

export interface PlatformConfig {
  /** PostgreSQL connection string is present (server-only value is never returned). */
  databaseConfigured: boolean;
  /** Identity-provider mode is used whenever GitHub OAuth and PostgreSQL are configured. */
  authMode: PlatformAuthMode;
  /** AI review is opt-in; enabling it must never happen implicitly by connecting GitHub. */
  aiReviewOptIn: boolean;
  aiProviderConfigured: boolean;
  aiProvider: string | null;
  aiModel: string | null;
  githubAppConfigured: boolean;
  githubPublishTokenConfigured: boolean;
  githubLoginConfigured: boolean;
  githubInstallConfigured: boolean;
  apiBaseUrl: string | null;
  demoMode: boolean;
}

function hasEnv(name: string, environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment[name];
  return typeof value === "string" && value.trim().length > 0;
}

export function getPostgresUrl(): string | null {
  const url = process.env.FORGEIQ_POSTGRES_URL || process.env.DATABASE_URL;
  return url && url.trim().length > 0 ? url.trim() : null;
}

export function isDatabaseConfigured(): boolean {
  return getPostgresUrl() !== null;
}

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  redirectUri: string | null;
}

function validHttpsUrlFrom(environment: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = environment[name]?.trim() || fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must use HTTPS and must not contain credentials, query parameters or fragments.`);
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * GitHub OAuth is the production identity provider for the web console. It is
 * intentionally separate from the GitHub App installation used for repository
 * access: a user can sign in even before an App is installed, and an App
 * installation never grants console identity by itself.
 */
export function getGitHubOAuthConfig(environment: NodeJS.ProcessEnv = process.env): GitHubOAuthConfig | null {
  const clientId = environment.FORGEIQ_GITHUB_OAUTH_CLIENT_ID?.trim()
    || environment.GITHUB_OAUTH_CLIENT_ID?.trim()
    || "";
  const clientSecret = environment.FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET?.trim()
    || environment.GITHUB_OAUTH_CLIENT_SECRET?.trim()
    || "";
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    authorizeUrl: validHttpsUrlFrom(environment, "FORGEIQ_GITHUB_OAUTH_AUTHORIZE_URL", "https://github.com/login/oauth/authorize"),
    tokenUrl: validHttpsUrlFrom(environment, "FORGEIQ_GITHUB_OAUTH_TOKEN_URL", "https://github.com/login/oauth/access_token"),
    apiBaseUrl: validHttpsUrlFrom(environment, "FORGEIQ_GITHUB_OAUTH_API_BASE_URL", "https://api.github.com"),
    redirectUri: environment.FORGEIQ_GITHUB_OAUTH_REDIRECT_URI?.trim() || null,
  };
}

/**
 * Resolves the server-authoritative authentication adapter.
 *
 * - A configured GitHub OAuth client plus PostgreSQL enables the production
 *   identity-provider adapter, including in local development.
 * - Production without that configuration fails closed (`unconfigured`).
 * - Non-production defaults to the explicit local-dev operator, unless
 *   `FORGEIQ_WEB_AUTH_MODE=unconfigured` is requested.
 */
export function resolveAuthMode(environment: NodeJS.ProcessEnv = process.env): PlatformAuthMode {
  let oauthConfigured = false;
  try {
    oauthConfigured = getGitHubOAuthConfig(environment) !== null;
  } catch {
    oauthConfigured = false;
  }
  const databaseConfigured = Boolean((environment.FORGEIQ_POSTGRES_URL || environment.DATABASE_URL)?.trim());
  if (oauthConfigured && databaseConfigured) return "identity-provider";

  const requested = environment.FORGEIQ_WEB_AUTH_MODE?.trim().toLowerCase();
  if (requested === "unconfigured") return "unconfigured";
  if (environment.NODE_ENV === "production") return "unconfigured";
  if (requested === "identity-provider") return "unconfigured";
  return "local-dev";
}

export function isExplicitDemoMode(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.FORGEIQ_DEMO_MODE?.trim().toLowerCase() === "true";
}

export function getPlatformConfig(): PlatformConfig {
  const aiProvider = process.env.FORGEIQ_AI_PROVIDER?.trim() || null;
  const aiModel = process.env.FORGEIQ_AI_MODEL?.trim() || null;
  const oauthConfigured = (() => {
    try {
      return getGitHubOAuthConfig() !== null;
    } catch {
      return false;
    }
  })();
  return {
    databaseConfigured: isDatabaseConfigured(),
    authMode: resolveAuthMode(),
    aiReviewOptIn: process.env.FORGEIQ_AI_REVIEW_OPT_IN === "true",
    aiProviderConfigured: hasEnv("OPENAI_API_KEY") || hasEnv("ANTHROPIC_API_KEY") || hasEnv("GEMINI_API_KEY") || hasEnv("FORGEIQ_AI_API_KEY"),
    aiProvider,
    aiModel,
    githubAppConfigured:
      hasEnv("FORGEIQ_GITHUB_APP_ID") && (hasEnv("FORGEIQ_GITHUB_APP_PRIVATE_KEY") || hasEnv("FORGEIQ_GITHUB_APP_PRIVATE_KEY_FILE")),
    githubPublishTokenConfigured: hasEnv("FORGEIQ_GITHUB_PUBLISH_TOKEN"),
    githubLoginConfigured: oauthConfigured,
    githubInstallConfigured:
      hasEnv("FORGEIQ_GITHUB_APP_SLUG") && hasEnv("FORGEIQ_GITHUB_APP_ID"),
    apiBaseUrl: process.env.FORGEIQ_API_URL?.trim() || null,
    demoMode: isExplicitDemoMode(),
  };
}

export function getGitHubApiBaseUrl(environment: NodeJS.ProcessEnv = process.env): string {
  return validHttpsUrlFrom(environment, "FORGEIQ_GITHUB_API_BASE_URL", "https://api.github.com");
}

export function getGitHubAppSlug(environment: NodeJS.ProcessEnv = process.env): string | null {
  const slug = environment.FORGEIQ_GITHUB_APP_SLUG?.trim();
  return slug && /^[A-Za-z0-9-]{1,100}$/.test(slug) ? slug : null;
}

/** Signs short-lived OAuth/installation state cookies. Never uses a hard-coded secret. */
export function getStateSigningSecret(environment: NodeJS.ProcessEnv = process.env): string {
  const value = environment.FORGEIQ_SESSION_SECRET?.trim()
    || environment.FORGEIQ_GITHUB_APP_STATE_SECRET?.trim()
    || environment.FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET?.trim()
    || environment.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  if (!value || value.length < 16) {
    throw new Error("A server session secret of at least 16 characters is required.");
  }
  return value;
}

export function getSessionTtlSeconds(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(environment.FORGEIQ_SESSION_TTL_SECONDS ?? "28800");
  if (!Number.isSafeInteger(raw) || raw < 300 || raw > 2_592_000) return 28_800;
  return raw;
}

export function isProductionRuntime(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.NODE_ENV === "production";
}

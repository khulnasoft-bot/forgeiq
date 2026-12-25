import type {
  GitHubPlatformStore,
  RepositorySyncInput,
  InstallationSyncInput,
} from "./platform-store.js";

export type GitHubInstallationLifecycleAction =
  | "created"
  | "deleted"
  | "suspended"
  | "unsuspended"
  | "new_permissions_accepted"
  | "unknown";

export interface GitHubInstallationWebhookEvent {
  event: "installation" | "installation_repositories";
  action: GitHubInstallationLifecycleAction | "added" | "removed";
  deliveryId: string | null;
  installationId: number;
  accountId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  repositorySelection: "all" | "selected" | null;
  permissions: Record<string, unknown>;
  events: unknown[];
  installedAt: string | null;
  repositories: RepositorySyncInput[];
  repositoriesRemoved: number[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function stringValue(value: unknown, max = 300): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, max) : null;
}

function parseRepository(value: unknown): RepositorySyncInput | null {
  const repo = asRecord(value);
  if (!repo) return null;
  const id = numberValue(repo.id);
  const name = stringValue(repo.name, 200);
  const fullName = stringValue(repo.full_name, 400);
  if (id === null || !name || !fullName) return null;
  const owner = asRecord(repo.owner);
  const ownerLogin = stringValue(owner?.login, 100) ?? fullName.split("/")[0] ?? "unknown";
  const selected = repo.selected === true;
  return {
    githubRepositoryId: id,
    name,
    fullName,
    ownerLogin,
    private: repo.private !== false,
    defaultBranch: stringValue(repo.default_branch, 200) ?? "main",
    htmlUrl: stringValue(repo.html_url, 500),
    language: stringValue(repo.language, 100),
    archived: repo.archived === true,
    disabled: repo.disabled === true,
    selected,
  };
}

export function parseGitHubInstallationWebhook(
  eventName: string,
  payload: unknown,
  deliveryId?: string | null
): GitHubInstallationWebhookEvent {
  if (eventName !== "installation" && eventName !== "installation_repositories") {
    throw new Error(`Unsupported GitHub installation webhook event: ${eventName}`);
  }
  const root = asRecord(payload);
  if (!root) throw new Error("Invalid GitHub installation webhook payload.");
  const installation = asRecord(root.installation);
  const installationId = numberValue(installation?.id);
  if (!installation || installationId === null) {
    throw new Error("Invalid GitHub installation webhook payload: installation.id is required.");
  }
  const account = asRecord(installation.account);
  const accountId = numberValue(account?.id);
  const accountLogin = stringValue(account?.login, 100);
  const accountType = stringValue(account?.type, 40);
  const selectionRaw = stringValue(installation.repository_selection, 20);
  const repositorySelection = selectionRaw === "all" || selectionRaw === "selected" ? selectionRaw : null;
  const permissions = asRecord(installation.permissions) ?? {};
  const events = Array.isArray(installation.events) ? installation.events.slice(0, 200) : [];
  const installedAt = stringValue(installation.created_at, 64);

  const rawAction = stringValue(root.action, 60) ?? "unknown";
  if (eventName === "installation") {
    const known = new Set(["created", "deleted", "suspended", "unsuspended", "new_permissions_accepted"]);
    const action = known.has(rawAction) ? rawAction as GitHubInstallationWebhookEvent["action"] : "unknown";
    const repositories = Array.isArray(root.repositories)
      ? root.repositories.map(parseRepository).filter((repo): repo is RepositorySyncInput => repo !== null)
      : [];
    return {
      event: "installation",
      action,
      deliveryId: deliveryId ?? null,
      installationId,
      accountId,
      accountLogin,
      accountType,
      repositorySelection,
      permissions,
      events,
      installedAt,
      repositories,
      repositoriesRemoved: [],
    };
  }

  const action = rawAction === "added" || rawAction === "removed" ? rawAction : "unknown";
  const added = Array.isArray(root.repositories_added)
    ? root.repositories_added.map(parseRepository).filter((repo): repo is RepositorySyncInput => repo !== null)
    : [];
  const removed = Array.isArray(root.repositories_removed) ? root.repositories_removed : [];
  const removedIds = removed
    .map((entry) => numberValue(asRecord(entry)?.id))
    .filter((id): id is number => id !== null);
  return {
    event: "installation_repositories",
    action,
    deliveryId: deliveryId ?? null,
    installationId,
    accountId,
    accountLogin,
    accountType,
    repositorySelection,
    permissions,
    events,
    installedAt,
    repositories: added.map((repo) => ({ ...repo, selected: true })),
    repositoriesRemoved: removedIds,
  };
}

export interface ApplyInstallationWebhookResult {
  handled: boolean;
  installationId: number;
  organizationId: string | null;
  status: string;
  repositoriesChanged: number;
}

/**
 * Applies verified installation lifecycle webhooks to the tenant stores.
 * Installation and installation_repositories events never grant console
 * identity; they only maintain GitHub App access records for the owning org.
 */
export async function applyGitHubInstallationWebhookEvent(
  store: GitHubPlatformStore,
  event: GitHubInstallationWebhookEvent
): Promise<ApplyInstallationWebhookResult> {
  const existing = await store.getInstallationByGitHubId(event.installationId);
  const organizationId = existing?.organizationId ?? null;

  if (event.event === "installation") {
    if (event.action === "unknown") {
      return { handled: false, installationId: event.installationId, organizationId, status: existing?.status ?? "unknown", repositoriesChanged: 0 };
    }
    const status = event.action === "deleted" ? "deleted" : event.action === "suspended" ? "suspended" : "active";
    const input: InstallationSyncInput = {
      githubInstallationId: event.installationId,
      ...(organizationId ? { organizationId } : {}),
      accountId: event.accountId,
      accountLogin: event.accountLogin,
      accountType: event.accountType,
      ...(event.repositorySelection ? { repositorySelection: event.repositorySelection } : {}),
      permissions: event.permissions,
      events: event.events,
      installedAt: event.installedAt,
      status,
    };
    const synced = await store.syncInstallation(input);
    let repositoriesChanged = 0;
    if (event.action === "created" && synced.organizationId && event.repositories.length > 0 && event.repositorySelection === "all") {
      const repos = await store.syncRepositories(
        synced.id,
        synced.organizationId,
        event.repositories.map((repo) => ({ ...repo, selected: true })),
        { replaceSelection: true }
      );
      repositoriesChanged = repos.length;
    } else if (event.action === "deleted") {
      repositoriesChanged = event.repositories.length;
    }
    await store.recordInstallationEvent({
      githubInstallationId: event.installationId,
      organizationId: synced.organizationId,
      deliveryId: event.deliveryId,
      eventType: event.event,
      action: String(event.action),
      summary: {
        accountLogin: event.accountLogin,
        repositorySelection: event.repositorySelection,
        status,
      },
    });
    return {
      handled: true,
      installationId: event.installationId,
      organizationId: synced.organizationId,
      status,
      repositoriesChanged,
    };
  }

  if (event.action === "unknown") {
    return { handled: false, installationId: event.installationId, organizationId, status: existing?.status ?? "unknown", repositoriesChanged: 0 };
  }
  let resolved = existing;
  if (!resolved) {
    const synced = await store.syncInstallation({
      githubInstallationId: event.installationId,
      accountId: event.accountId,
      accountLogin: event.accountLogin,
      accountType: event.accountType,
      ...(event.repositorySelection ? { repositorySelection: event.repositorySelection } : {}),
      permissions: event.permissions,
      events: event.events,
      installedAt: event.installedAt,
      status: "active",
    });
    resolved = { id: synced.id, organizationId: synced.organizationId, githubInstallationId: event.installationId, status: "active", repositorySelection: event.repositorySelection ?? "selected" };
  }
  let changed = 0;
  if (event.action === "added" && resolved.organizationId && event.repositories.length > 0) {
    await store.syncRepositories(
      resolved.id,
      resolved.organizationId,
      event.repositories.map((repo) => ({ ...repo, selected: true }))
    );
    changed = event.repositories.length;
  } else if (event.action === "removed" && event.repositoriesRemoved.length > 0) {
    const removed = await store.markRepositoriesRemoved(event.installationId, event.repositoriesRemoved);
    changed = removed.removed;
  }
  await store.recordInstallationEvent({
    githubInstallationId: event.installationId,
    organizationId: resolved.organizationId,
    deliveryId: event.deliveryId,
    eventType: event.event,
    action: String(event.action),
    summary: {
      added: event.repositories.map((repo) => repo.fullName),
      removed: event.repositoriesRemoved,
    },
  });
  return {
    handled: true,
    installationId: event.installationId,
    organizationId: resolved.organizationId,
    status: resolved.status,
    repositoriesChanged: changed,
  };
}

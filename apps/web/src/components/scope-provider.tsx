"use client";

import * as React from "react";

interface ScopeOrganization {
  id: string;
  name: string;
  plan: string;
  initials: string;
  repositoryCount: number;
}

interface ScopeRepository {
  id: string;
  name: string;
  fullName: string;
  openFindings: number;
  openPullRequests: number;
  securityStatus: "healthy" | "attention" | "critical";
}

interface WorkspaceScopeValue {
  organizations: ScopeOrganization[];
  repositories: ScopeRepository[];
  organizationId: string;
  repositoryId: string | null;
  organization: ScopeOrganization;
  repository: ScopeRepository | null;
  setOrganizationId: (id: string) => void;
  setRepositoryId: (id: string | null) => void;
}

const STORAGE_ORG = "forgeiq.ui.organization";
const STORAGE_REPO = "forgeiq.ui.repository";

const WorkspaceScopeContext = React.createContext<WorkspaceScopeValue | null>(null);

export function WorkspaceScopeProvider({
  organizations,
  repositories,
  children,
}: {
  organizations: ScopeOrganization[];
  repositories: ScopeRepository[];
  children: React.ReactNode;
}) {
  const defaultOrg: ScopeOrganization =
    organizations[0] ?? { id: "", name: "", plan: "", initials: "--", repositoryCount: 0 };
  const [organizationId, setOrganizationIdState] = React.useState(defaultOrg.id);
  const [repositoryId, setRepositoryIdState] = React.useState<string | null>(null);

  // UI preferences only: restored after mount, never a source of app data.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const savedOrg = window.localStorage.getItem(STORAGE_ORG);
      if (savedOrg && organizations.some((org) => org.id === savedOrg)) {
        setOrganizationIdState(savedOrg);
      }
      const savedRepo = window.localStorage.getItem(STORAGE_REPO);
      if (savedRepo && repositories.some((repo) => repo.id === savedRepo)) {
        setRepositoryIdState(savedRepo);
      }
    } catch {
      // Storage can be unavailable in privacy modes; defaults still apply.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setOrganizationId = React.useCallback((id: string) => {
    setOrganizationIdState(id);
    try {
      window.localStorage.setItem(STORAGE_ORG, id);
    } catch {
      // ignore
    }
  }, []);

  const setRepositoryId = React.useCallback((id: string | null) => {
    setRepositoryIdState(id);
    try {
      if (id) window.localStorage.setItem(STORAGE_REPO, id);
      else window.localStorage.removeItem(STORAGE_REPO);
    } catch {
      // ignore
    }
  }, []);

  const organization = organizations.find((org) => org.id === organizationId) ?? defaultOrg;
  const repository = repositoryId ? repositories.find((repo) => repo.id === repositoryId) ?? null : null;

  if (!organization) {
    throw new Error("WorkspaceScopeProvider requires at least one organization");
  }

  const value: WorkspaceScopeValue = {
    organizations,
    repositories,
    organizationId: organization.id,
    repositoryId: repository?.id ?? null,
    organization,
    repository,
    setOrganizationId,
    setRepositoryId,
  };

  return <WorkspaceScopeContext.Provider value={value}>{children}</WorkspaceScopeContext.Provider>;
}

export function useWorkspaceScope(): WorkspaceScopeValue {
  const context = React.useContext(WorkspaceScopeContext);
  if (!context) {
    throw new Error("useWorkspaceScope must be used inside WorkspaceScopeProvider");
  }
  return context;
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";
import { getForgeIQApi } from "./live";

const ENV_KEYS = ["FORGEIQ_POSTGRES_URL", "DATABASE_URL", "FORGEIQ_DEMO_MODE"] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
  (typeof ENV_KEYS)[number],
  string | undefined
>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function useDatabase(): void {
  process.env.FORGEIQ_POSTGRES_URL = "postgresql://forgeiq:test@localhost:5432/forgeiq";
  delete process.env.FORGEIQ_DEMO_MODE;
}

function stubFetch(handler: (url: string) => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => handler(String(input)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  useDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    const original = ORIGINAL_ENV[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

describe("live adapter team members", () => {
  const organizationPayload = {
    id: "org_alpha",
    name: "Lattice Works",
    slug: "lattice-works",
    plan: "team",
    billingEmail: null,
    securityContact: null,
    region: "eu-west-1",
    dataRetentionDays: 90,
    aiReviewOptIn: false,
    memberCount: 5,
    repositoryCount: 0,
    installationCount: 0,
    createdAt: "2025-01-02T03:04:05.000Z",
    updatedAt: "2026-01-02T03:04:05.000Z",
  };

  const membersPayload = [
    {
      userId: "usr_owner",
      email: "maya.chen@example.com",
      displayName: "Maya Chen",
      avatarUrl: null,
      role: "OWNER",
      joinedAt: "2025-01-02T03:04:05.000Z",
      lastLoginAt: "2026-12-24T10:00:00.000Z",
    },
    {
      userId: "usr_admin",
      email: "arjun.patel@example.com",
      displayName: "Arjun Patel",
      avatarUrl: null,
      role: "ADMIN",
      joinedAt: "2025-02-01T00:00:00.000Z",
      lastLoginAt: "2026-12-23T09:30:00.000Z",
    },
    {
      userId: "usr_dev",
      email: "sam.okafor@example.com",
      displayName: "Sam Okafor",
      avatarUrl: null,
      role: "DEVELOPER",
      joinedAt: "2025-06-01T00:00:00.000Z",
      lastLoginAt: null,
    },
    {
      userId: "usr_security",
      email: "nora.hassan@example.com",
      displayName: "Nora Hassan",
      avatarUrl: null,
      role: "SECURITY_REVIEWER",
      joinedAt: "2025-07-01T00:00:00.000Z",
      lastLoginAt: "2026-12-20T12:00:00.000Z",
    },
    {
      userId: "usr_reader",
      email: "ravi.kumar@example.com",
      displayName: "Ravi Kumar",
      avatarUrl: null,
      role: "READ_ONLY",
      joinedAt: "2025-08-01T00:00:00.000Z",
      lastLoginAt: "2026-12-19T08:00:00.000Z",
    },
  ];

  it("fetches organization members from the members route and maps them to the web contract", async () => {
    const fetchMock = stubFetch((url) => {
      if (url === "/api/forgeiq/organizations") {
        return jsonResponse({ data: { organizations: [organizationPayload] }, meta: {} });
      }
      if (url === "/api/forgeiq/organizations/org_alpha/members") {
        return jsonResponse({ data: { members: membersPayload }, meta: {} });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const members = await getForgeIQApi().getTeamMembers();

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/forgeiq/organizations",
      "/api/forgeiq/organizations/org_alpha/members",
    ]);
    expect(members).toHaveLength(5);

    expect(members[0]).toEqual({
      id: "usr_owner",
      name: "Maya Chen",
      email: "maya.chen@example.com",
      initials: "MC",
      role: "Owner",
      twoFactor: false,
      lastActiveAt: "2026-12-24T10:00:00.000Z",
      joinedAt: "2025-01-02T03:04:05.000Z",
      repositories: "All repositories",
    });
    expect(members.map((member) => member.role)).toEqual([
      "Owner",
      "Admin",
      "Member",
      "Maintainer",
      "Auditor",
    ]);
    expect(members[2]).toMatchObject({
      id: "usr_dev",
      initials: "SO",
      lastActiveAt: "2025-06-01T00:00:00.000Z",
    });
    expect(members[4]).toMatchObject({
      role: "Auditor",
      repositories: "Read-only · all repositories",
    });
  });

  it("returns an empty list without fetching when no database is configured", async () => {
    delete process.env.FORGEIQ_POSTGRES_URL;
    delete process.env.DATABASE_URL;
    const fetchMock = stubFetch(() => {
      throw new Error("fetch should not be called without a configured database");
    });

    await expect(getForgeIQApi().getTeamMembers()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps organizations from the organizations route envelope", async () => {
    stubFetch((url) => {
      if (url === "/api/forgeiq/organizations") {
        return jsonResponse({
          data: {
            organizations: [
              {
                id: "org_alpha",
                name: "Lattice Works",
                slug: "lattice-works",
                plan: "team",
                billingEmail: null,
                securityContact: "security@example.com",
                region: "eu-west-1",
                dataRetentionDays: 90,
                aiReviewOptIn: false,
                memberCount: 3,
                repositoryCount: 2,
                installationCount: 1,
                createdAt: "2025-01-02T03:04:05.000Z",
                updatedAt: "2026-01-02T03:04:05.000Z",
              },
            ],
          },
          meta: {},
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const organizations = await getForgeIQApi().getOrganizations();

    expect(organizations).toHaveLength(1);
    expect(organizations[0]).toMatchObject({
      id: "org_alpha",
      name: "Lattice Works",
      initials: "LW",
      billingEmail: "",
      securityContact: "security@example.com",
      memberCount: 3,
    });
  });

  it("returns an empty list when the principal has no organizations", async () => {
    const fetchMock = stubFetch((url) => {
      if (url === "/api/forgeiq/organizations") {
        return jsonResponse({ data: { organizations: [] }, meta: {} });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    await expect(getForgeIQApi().getTeamMembers()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces a members route failure as a service error instead of empty data", async () => {
    stubFetch((url) => {
      if (url === "/api/forgeiq/organizations") {
        return jsonResponse({ data: { organizations: [organizationPayload] }, meta: {} });
      }
      return jsonResponse({ error: { code: "SERVICE_UNAVAILABLE", message: "boom" } }, 500);
    });

    const error = await getForgeIQApi()
      .getTeamMembers()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ForgeIQServiceError);
    expect((error as ForgeIQServiceError).code).toBe("SERVICE_UNAVAILABLE");
  });
});

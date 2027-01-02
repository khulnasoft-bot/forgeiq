import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DemoBadge, DemoNotice, PageHeader } from "@/components/shared/page";
import { InviteMemberDialog } from "@/components/settings/invite-member-dialog";
import { TeamMembersPanel } from "@/components/settings/team-members-panel";
import { getForgeIQApi, isDemoMode } from "@/lib/forgeiq-api";

export const metadata: Metadata = { title: "Team & Members" };
export default async function TeamMembersPage() {
  const api = getForgeIQApi();
  const demoMode = isDemoMode();
  const [organizations, members, invitations] = await Promise.all([
    api.getOrganizations(),
    api.getTeamMembers(),
    api.listTeamInvitations(),
  ]);
  const organization = organizations[0];
  if (!organization) notFound();

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        eyebrow="Settings"
        title="Team & members"
        description="Who can access this organization, what their role lets them approve, and which invitations are still pending."
        meta={
          <>
            {demoMode ? <DemoBadge /> : null}
            <span>
              {organization.name} · {organization.slug} · {organization.plan} plan
            </span>
          </>
        }
        actions={<InviteMemberDialog />}
      />
      {demoMode ? (
        <DemoNotice compact>
          Demo data — invitations, role changes, and removals are validated and held in this browser session only. Nothing is emailed,
          saved, or written to the audit log.
        </DemoNotice>
      ) : (
        <DemoNotice compact>
          Members are read live from your organization. Invitations, role changes, and removals made here are not saved yet.
          Two-factor enrollment and per-member repository scopes are not tracked by the backend yet.
        </DemoNotice>
      )}
      <TeamMembersPanel members={members} invitations={invitations} />
    </div>
  );
}

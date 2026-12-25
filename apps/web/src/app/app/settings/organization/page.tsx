import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DemoBadge, DemoNotice, PageHeader } from "@/components/shared/page";
import { OrganizationSettingsPanel } from "@/components/settings/organization-settings-panel";
import { getForgeIQApi, isDemoMode } from "@/lib/forgeiq-api";

export const metadata: Metadata = { title: "Organization Settings" };
export default async function OrganizationSettingsPage() {
  const api = getForgeIQApi();
  const demoMode = isDemoMode();
  const [organizations, members] = await Promise.all([api.getOrganizations(), api.getTeamMembers()]);
  const organization = organizations[0];
  if (!organization) notFound();

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        eyebrow="Settings"
        title="Organization"
        description="Organization profile, data processing region, retention, roles, and team membership."
        meta={
          <>
            {demoMode ? <DemoBadge /> : null}
            <span>
              {organization.name} · {organization.slug} · {organization.plan} plan
            </span>
          </>
        }
      />
      {demoMode ? (
        <DemoNotice compact>
          Demo data — profile edits and invitations are validated in the browser and never saved or sent. In production,
          authorized members can manage this organization.
        </DemoNotice>
      ) : (
        <DemoNotice compact>
          Members are read live from your organization. Profile edits and invitations made here are not saved yet.
        </DemoNotice>
      )}
      <OrganizationSettingsPanel organization={organization} members={members} />
    </div>
  );
}

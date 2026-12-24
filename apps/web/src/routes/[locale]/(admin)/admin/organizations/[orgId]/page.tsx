import { AdminView } from "@/components/layout/AdminView";
import { OrganizationDetail } from "@/components/organizations/OrganizationDetail";
import { getOrganization, listOrganizations } from "@/lib/api/organizations";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, orgId: string) {
  const [org, orgs] = await Promise.all([
    getOrganization(token, orgId).catch(() => notFound()),
    listOrganizations(token),
  ]);
  return <OrganizationDetail key={org.id} org={org} orgs={orgs} />;
}

export default function OrganizationPage({ params }: PageProps<{ orgId: string }>) {
  return <AdminView load={(token) => render(token, params.orgId)} />;
}

import { AdminView } from "@/components/layout/AdminView";
import { OrganizationsList } from "@/components/organizations/OrganizationsList";
import { listPlatformAudit, listPlatformTenants } from "@/lib/api/admin";
import { listOrganizations, organizationSummary } from "@/lib/api/organizations";

async function render(token: string) {
  const [organizations, summary, tenants, audit] = await Promise.all([
    listOrganizations(token),
    organizationSummary(token),
    listPlatformTenants(token),
    listPlatformAudit(token),
  ]);
  return (
    <OrganizationsList
      initialOrganizations={organizations}
      initialSummary={summary}
      tenants={tenants}
      audit={audit}
    />
  );
}

export default function OrganizationsPage() {
  return <AdminView load={(token) => render(token)} />;
}

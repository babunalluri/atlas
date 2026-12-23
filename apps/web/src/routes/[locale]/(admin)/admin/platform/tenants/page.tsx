import { PlatformTenantsPanel } from "@/components/platform/PlatformTenantsPanel";
import {
  listPlatformAudit,
  listPlatformTenants,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [tenants, audit] = await Promise.all([
    listPlatformTenants(token),
    listPlatformAudit(token),
  ]);
  return <PlatformTenantsPanel initialTenants={tenants} initialAudit={audit} />;
}

export default function PlatformTenantsPage() {
  return <AdminView load={(token) => render(token)} />;
}

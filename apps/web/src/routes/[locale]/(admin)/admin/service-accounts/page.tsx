import { ServiceAccountList } from "@/components/security/ServiceAccountList";
import { listServiceAccounts } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const accounts = await listServiceAccounts(token);
  return <ServiceAccountList initial={accounts} />;
}

export default function ServiceAccountsPage() {
  return <AdminView load={(token) => render(token)} />;
}

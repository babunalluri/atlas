import { BillingPanel } from "@/components/billing/BillingPanel";
import {
  getTenantBillingWallet,
  listTenantBillingLedger,
  listTenantBillingPlans,
  listTenantUsers,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  searchParams,
}: {
  searchParams: { userId?: string };
}) {
  const params = searchParams;
  const [wallet, plans, ledger, users] = await Promise.all([
    getTenantBillingWallet(token),
    listTenantBillingPlans(token),
    listTenantBillingLedger(token),
    listTenantUsers(token),
  ]);
  return (
    <BillingPanel
      initialWallet={wallet}
      initialPlans={plans}
      initialLedger={ledger}
      users={users}
      prefillUserId={params.userId ?? null}
    />
  );
}

export default function BillingPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, { searchParams: Object.fromEntries(searchParams) as never })} />;
}

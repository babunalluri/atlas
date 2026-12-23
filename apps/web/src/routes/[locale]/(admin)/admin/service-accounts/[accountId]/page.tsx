import { notFound } from "@/lib/router";

import { ServiceAccountEditor } from "@/components/security/ServiceAccountEditor";
import { getServiceAccount } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { accountId: string };
}) {
  const { accountId } = params;
  try {
    const account = await getServiceAccount(
      token,
      accountId,
    );
    return <ServiceAccountEditor mode="edit" initial={account} />;
  } catch {
    notFound();
  }
}

export default function ServiceAccountDetailPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

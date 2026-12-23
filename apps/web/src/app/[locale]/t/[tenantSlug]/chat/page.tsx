import { notFound } from "next/navigation";

import { auth } from "@/auth";
import { WorkflowChooser } from "@/components/chat/WorkflowChooser";
import { getPublicTenantBranding } from "@/lib/api/admin";

/** Tenant home: the end-user chat chooser. */
export default async function TenantHome({
  params,
}: {
  params: Promise<{ tenantSlug: string }>;
}) {
  const { tenantSlug } = await params;
  const session = await auth();
  let tenant;
  try {
    tenant = await getPublicTenantBranding(tenantSlug);
  } catch {
    notFound();
  }
  return <WorkflowChooser tenant={tenant} serverSession={session} />;
}

import { WorkflowChooser } from "@/components/chat/WorkflowChooser";
import { getPublicTenantBranding } from "@/lib/api/admin";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

/** Tenant home: the end-user chat chooser. */
export default function TenantHome({ params }: PageProps<{ tenantSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const tenant = await getPublicTenantBranding(params.tenantSlug).catch(() => notFound());
        return <WorkflowChooser tenant={tenant} />;
      }}
    />
  );
}

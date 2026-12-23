import { WorkspaceSettingsPage } from "@/components/chat/WorkspaceSettingsPage";
import { getPublicTenantBranding } from "@/lib/api/admin";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

export default function TenantSettingsPage({ params }: PageProps<{ tenantSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const tenant = await getPublicTenantBranding(params.tenantSlug).catch(() => notFound());
        return <WorkspaceSettingsPage tenant={tenant} />;
      }}
    />
  );
}

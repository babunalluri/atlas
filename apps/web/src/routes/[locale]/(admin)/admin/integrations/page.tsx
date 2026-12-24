import { ChannelBindingsPanel } from "@/components/integrations/ChannelBindingsPanel";
import { ConnectedAppsPanel } from "@/components/integrations/ConnectedAppsPanel";
import { IntegrationsTabs } from "@/components/integrations/IntegrationsTabs";
import { ToolkitIntegrations } from "@/components/integrations/ToolkitIntegrations";
import {
  getWorkspaceInfo,
  listChannelBindings,
  listCredentials,
  listTeamCatalog,
  listToolDefinitions,
  listToolkitCatalog,
  listWorkflowCatalog,
} from "@/lib/api/admin";
import { getIntegrationsAdmin } from "@/lib/api/integrations";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [apps, catalog, credentials, tools, bindings, teamsPage, workflowsPage, workspace] =
    await Promise.all([
      getIntegrationsAdmin(token),
      listToolkitCatalog(token),
      listCredentials(token),
      listToolDefinitions(token),
      listChannelBindings(token).catch(() => []),
      listTeamCatalog(token, { page: 1, pageSize: 100 }).catch(() => ({
        items: [] as Array<{ id: string; name: string; slug: string }>,
      })),
      listWorkflowCatalog(token, { page: 1, pageSize: 100 }).catch(() => ({
        items: [] as Array<{ id: string; name: string; slug: string }>,
      })),
      getWorkspaceInfo(token).catch(() => null),
    ]);
  return (
    <IntegrationsTabs
      panels={{
        apps: <ConnectedAppsPanel initial={apps} />,
        toolkits: (
          <ToolkitIntegrations
            catalog={catalog}
            initialCredentials={credentials}
            initialTools={tools}
          />
        ),
        channels: (
          <ChannelBindingsPanel
            initialBindings={bindings}
            credentials={credentials}
            teams={teamsPage.items.map((item) => ({
              id: item.id,
              name: item.name,
              slug: item.slug,
            }))}
            workflows={workflowsPage.items.map((item) => ({
              id: item.id,
              name: item.name,
              slug: item.slug,
            }))}
            tenantSlug={workspace?.slug ?? "workspace"}
          />
        ),
      }}
    />
  );
}

export default function IntegrationsPage() {
  return <AdminView load={(token) => render(token)} />;
}

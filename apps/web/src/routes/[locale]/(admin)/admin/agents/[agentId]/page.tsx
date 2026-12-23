import { AgentEditor } from "@/components/agent-builder/AgentEditor";
import { getAgent, listCredentials, listToolDefinitions } from "@/lib/api/admin";
import { listWorkspaceModels } from "@/lib/api/llms";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { agentId: string };
}) {
  const { agentId } = params;
  const [agent, toolDefinitions, credentials, workspaceModels] = await Promise.all([
    getAgent(token, agentId),
    listToolDefinitions(token),
    listCredentials(token),
    listWorkspaceModels(token),
  ]);
  return (
    <AgentEditor
      initial={agent}
      toolDefinitions={toolDefinitions}
      credentials={credentials}
      workspaceModels={workspaceModels}
    />
  );
}

export default function AgentEditorPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

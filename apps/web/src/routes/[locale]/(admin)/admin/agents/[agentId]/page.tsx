import { AgentEditor } from "@/components/agent-builder/AgentEditor";
import { getAgent, listCredentials, listToolDefinitions } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { agentId: string };
}) {
  const { agentId } = params;
  const [agent, toolDefinitions, credentials] = await Promise.all([
    getAgent(token, agentId),
    listToolDefinitions(token),
    listCredentials(token),
  ]);
  return (
    <AgentEditor
      initial={agent}
      toolDefinitions={toolDefinitions}
      credentials={credentials}
    />
  );
}

export default function AgentEditorPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

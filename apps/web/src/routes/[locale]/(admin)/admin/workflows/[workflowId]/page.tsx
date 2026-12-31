import { WorkflowEditor } from "@/components/workflow-builder/WorkflowEditor";
import { getWorkflow, listAgents, listTeams, listToolDefinitions } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { workflowId: string };
}) {
  const { workflowId } = params;
  const [workflow, agents, teams, tools] = await Promise.all([
    getWorkflow(token, workflowId),
    listAgents(token),
    listTeams(token),
    listToolDefinitions(token),
  ]);
  return <WorkflowEditor initial={workflow} agents={agents} teams={teams} tools={tools} />;
}

export default function WorkflowEditorPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

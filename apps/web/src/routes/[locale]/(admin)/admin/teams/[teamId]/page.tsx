import { TeamEditor } from "@/components/team-builder/TeamEditor";
import {
  getTeam,
  listAgents,
  listCredentials,
  listToolDefinitions,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { teamId: string };
}) {
  const { teamId } = params;
  const [team, agents, toolDefinitions, credentials] = await Promise.all([
    getTeam(token, teamId),
    listAgents(token),
    listToolDefinitions(token),
    listCredentials(token),
  ]);
  return (
    <TeamEditor
      initial={team}
      agents={agents}
      toolDefinitions={toolDefinitions}
      credentials={credentials}
    />
  );
}

export default function TeamEditorPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

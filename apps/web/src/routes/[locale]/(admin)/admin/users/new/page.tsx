import { UserEditor } from "@/components/users/UserEditor";
import { listTeams, listTenantUsers, listWorkflows } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  searchParams,
}: {
  searchParams: { name?: string };
}) {
  const [workflows, teams, users] = await Promise.all([
    listWorkflows(token),
    listTeams(token),
    listTenantUsers(token),
  ]);
  const params = searchParams;

  return (
    <UserEditor
      mode="create"
      workflows={workflows}
      teams={teams}
      defaultDisplayName={params.name?.trim() ?? ""}
      takenEmails={users
        .map((user) => user.email)
        .filter((email): email is string => Boolean(email))}
    />
  );
}

export default function NewUserPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, { searchParams: Object.fromEntries(searchParams) as never })} />;
}

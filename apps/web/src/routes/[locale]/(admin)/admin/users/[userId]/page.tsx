import { notFound } from "@/lib/router";

import { UserEditor } from "@/components/users/UserEditor";
import {
  getKeptAboutUser,
  getTenantUser,
  getUserWingAccess,
  getWorkspaceInfo,
  listTeams,
  listTenantUsers,
  listWorkflows,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import { listDepartments, listWings } from "@/lib/api/wings";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { userId: string };
}) {
  const { userId } = params;
  try {
    const [user, workflows, teams, users, wings, departments, wingAccess, kept, workspace] =
      await Promise.all([
        getTenantUser(token, userId),
        listWorkflows(token),
        listTeams(token),
        listTenantUsers(token),
        listWings(token).then((page) => page.items, () => []),
        listDepartments(token).catch(() => []),
        getUserWingAccess(token, userId).catch(() => null),
        getKeptAboutUser(token, userId).catch(() => null),
        getWorkspaceInfo(token).catch(() => null),
      ]);
    return (
      <UserEditor
        mode="edit"
        initial={user}
        workflows={workflows}
        teams={teams}
        wings={wings}
        departments={departments}
        wingAccess={wingAccess}
        kept={kept}
        meId={workspace?.user_id ?? null}
        takenEmails={users
          .filter((item) => item.id !== user.id)
          .map((item) => item.email)
          .filter((email): email is string => Boolean(email))}
      />
    );
  } catch {
    notFound();
  }
}

export default function UserDetailPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

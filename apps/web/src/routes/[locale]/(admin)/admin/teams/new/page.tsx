import { redirect } from "@/i18n/navigation";

import { createTeam } from "@/lib/api/admin";
import { provisionalSlug } from "@/lib/validation/agent-form";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { locale: string };
}) {
  const { locale } = params;
  const created = await createTeam(token, {
    name: "Untitled team",
    slug: provisionalSlug("team"),
  });
  return redirect({ href: `/admin/teams/${created.id}`, locale });
}

export default function NewTeamPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

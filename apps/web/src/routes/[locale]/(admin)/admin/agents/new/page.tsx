import { redirect } from "@/i18n/navigation";

import { createAgent } from "@/lib/api/admin";
import { provisionalSlug } from "@/lib/validation/agent-form";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { locale: string };
}) {
  const { locale } = params;
  const created = await createAgent(token, {
    name: "Untitled agent",
    slug: provisionalSlug("agent"),
  });
  return redirect({ href: `/admin/agents/${created.id}`, locale });
}

export default function NewAgentPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

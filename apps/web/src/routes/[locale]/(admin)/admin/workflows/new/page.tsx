import { redirect } from "@/i18n/navigation";

import { createWorkflow } from "@/lib/api/admin";
import { provisionalSlug } from "@/lib/validation/agent-form";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { locale: string };
}) {
  const { locale } = params;
  const created = await createWorkflow(token, {
    name: "Untitled workflow",
    slug: provisionalSlug("workflow"),
  });
  return redirect({ href: `/admin/workflows/${created.id}`, locale });
}

export default function NewWorkflowPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

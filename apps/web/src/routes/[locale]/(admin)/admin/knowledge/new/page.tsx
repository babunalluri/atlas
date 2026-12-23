import { redirect } from "@/i18n/navigation";

import { createKnowledgeBase } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { locale: string };
}) {
  const { locale } = params;
  const created = await createKnowledgeBase(
    token,
    "Untitled knowledge",
  );
  return redirect({ href: `/admin/knowledge/${created.id}`, locale });
}

export default function NewKnowledgePage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

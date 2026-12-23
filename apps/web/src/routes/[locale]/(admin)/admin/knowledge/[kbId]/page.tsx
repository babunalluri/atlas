import { notFound } from "@/lib/router";

import { KnowledgeEditor } from "@/components/knowledge/KnowledgeEditor";
import {
  listKnowledgeBases,
  listKnowledgeSources,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { kbId: string };
}) {
  const { kbId } = params;
  const bases = await listKnowledgeBases(token);
  const base = bases.find((item) => item.id === kbId);
  if (!base) notFound();

  const sources = await listKnowledgeSources(token, kbId);
  return (
    <KnowledgeEditor knowledgeBase={base} initialSources={sources} />
  );
}

export default function KnowledgeDetailPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

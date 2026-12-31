import { KnowledgeEditor } from "@/components/knowledge/KnowledgeEditor";
import { AdminView } from "@/components/layout/AdminView";
import { ApiError } from "@/lib/agentos/client";
import { getKnowledgeBase, listSources } from "@/lib/api/knowledge";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, kbId: string) {
  try {
    const [base, sources] = await Promise.all([
      getKnowledgeBase(token, kbId),
      listSources(token, kbId),
    ]);
    return <KnowledgeEditor key={base.id} initialBase={base} initialSources={sources} />;
  } catch (reason) {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) notFound();
    throw reason;
  }
}

export default function KnowledgeDetailPage({ params }: PageProps) {
  const { kbId } = params as { kbId: string };
  return <AdminView load={(token) => render(token, kbId)} />;
}

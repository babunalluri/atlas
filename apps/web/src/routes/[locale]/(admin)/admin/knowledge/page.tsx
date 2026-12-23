import { KnowledgeList } from "@/components/knowledge/KnowledgeList";
import {
  listIngestionStatuses,
  listKnowledgeBases,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [sources, bases] = await Promise.all([
    listIngestionStatuses(token),
    listKnowledgeBases(token),
  ]);
  return <KnowledgeList bases={bases} sources={sources} />;
}

export default function KnowledgePage() {
  return <AdminView load={(token) => render(token)} />;
}

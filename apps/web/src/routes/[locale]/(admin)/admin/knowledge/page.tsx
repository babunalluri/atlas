import { KnowledgeList } from "@/components/knowledge/KnowledgeList";
import { AdminView } from "@/components/layout/AdminView";
import { listKnowledgeBases } from "@/lib/api/knowledge";

async function render(token: string) {
  return <KnowledgeList bases={await listKnowledgeBases(token)} />;
}

export default function KnowledgePage() {
  return <AdminView load={(token) => render(token)} />;
}

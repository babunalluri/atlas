import { ImpressionList } from "@/components/impressions/ImpressionList";
import { AdminView } from "@/components/layout/AdminView";
import { getImpressionStats, listImpressions } from "@/lib/api/impressions";

async function render(token: string) {
  const [stats, page] = await Promise.all([
    getImpressionStats(token),
    listImpressions(token, { limit: 25, offset: 0 }),
  ]);
  return <ImpressionList initialStats={stats} initialPage={page} />;
}

export default function ImpressionsPage() {
  return <AdminView load={(token) => render(token)} />;
}

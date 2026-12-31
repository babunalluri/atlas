import { ImpressionDetail } from "@/components/impressions/ImpressionDetail";
import { AdminView } from "@/components/layout/AdminView";
import { ApiError } from "@/lib/agentos/client";
import { getImpression } from "@/lib/api/impressions";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, impressionId: string) {
  try {
    const row = await getImpression(token, impressionId);
    return <ImpressionDetail key={row.id} initial={row} />;
  } catch (reason) {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) notFound();
    throw reason;
  }
}

export default function ImpressionDetailPage({ params }: PageProps) {
  const { impressionId } = params as { impressionId: string };
  return <AdminView load={(token) => render(token, impressionId)} />;
}

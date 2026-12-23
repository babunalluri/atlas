import { EvalDetail } from "@/components/evals/EvalDetail";
import { getEval } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { evalId: string };
}) {
  const { evalId } = params;
  const definition = await getEval(token, evalId);
  return <EvalDetail definition={definition} />;
}

export default function EvalDetailPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

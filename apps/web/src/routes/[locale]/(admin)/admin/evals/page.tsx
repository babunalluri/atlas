import { EvalList } from "@/components/evals/EvalList";
import { listEvals, listEvalTargets } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [evals, targets] = await Promise.all([
    listEvals(token),
    listEvalTargets(token),
  ]);
  return <EvalList evals={evals} targets={targets} />;
}

export default function EvalsPage() {
  return <AdminView load={(token) => render(token)} />;
}

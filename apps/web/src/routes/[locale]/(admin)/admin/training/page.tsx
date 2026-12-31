import { TrainingPanel } from "@/components/training/TrainingPanel";
import { AdminView } from "@/components/layout/AdminView";
import { getTrainingStats, listTrainingTargets } from "@/lib/api/training";

async function render(token: string) {
  const [stats, targets] = await Promise.all([getTrainingStats(token), listTrainingTargets(token)]);
  return <TrainingPanel initialStats={stats} initialTargets={targets.items} />;
}

export default function TrainingPage() {
  return <AdminView load={(token) => render(token)} />;
}

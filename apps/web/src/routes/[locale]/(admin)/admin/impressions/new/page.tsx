import { ImpressionCreate } from "@/components/impressions/ImpressionCreate";
import { AdminView } from "@/components/layout/AdminView";
import { listPeople, listTargets } from "@/lib/api/impressions";

async function render(token: string) {
  const [targets, people] = await Promise.all([listTargets(token), listPeople(token)]);
  return <ImpressionCreate targets={targets} people={people} />;
}

export default function NewImpressionPage() {
  return <AdminView load={(token) => render(token)} />;
}

import { AdminView } from "@/components/layout/AdminView";
import { SupportMode } from "@/components/support-mode/SupportMode";
import { listSupportGrants, listSupportOrgs } from "@/lib/api/support-mode";

async function render(token: string) {
  const [orgs, grants] = await Promise.all([listSupportOrgs(token), listSupportGrants(token)]);
  return <SupportMode orgs={orgs} initialGrants={grants} />;
}

export default function SupportModePage() {
  return <AdminView load={render} />;
}

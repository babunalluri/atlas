import { AgentMail } from "@/components/agent-mail/AgentMail";
import { AdminView } from "@/components/layout/AdminView";
import { listInboxes } from "@/lib/api/agent-mail";
import { listOrganizations } from "@/lib/api/organizations";

async function render(token: string) {
  const [rows, organizations] = await Promise.all([listInboxes(token), listOrganizations(token)]);
  return <AgentMail initialRows={rows} organizations={organizations} />;
}

export default function AgentMailPage() {
  return <AdminView load={render} />;
}

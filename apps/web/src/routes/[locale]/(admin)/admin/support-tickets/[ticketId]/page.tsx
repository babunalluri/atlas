import { AdminView } from "@/components/layout/AdminView";
import { TicketDetailView } from "@/components/support/TicketDetailView";
import { getWorkspaceInfo } from "@/lib/api/admin";
import { getTicket } from "@/lib/api/support-tickets";
import { supportDesk } from "@/lib/auth/desk-admin";
import type { PageProps } from "@/lib/router";

async function render(token: string, { params }: { params: { ticketId: string } }) {
  const [ticket, workspace] = await Promise.all([
    getTicket(token, params.ticketId),
    getWorkspaceInfo(token),
  ]);
  return <TicketDetailView initial={ticket} isAdmin={supportDesk(workspace) === "admin"} />;
}

export default function SupportTicketPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

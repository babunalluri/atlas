import { AdminView } from "@/components/layout/AdminView";
import { TicketList } from "@/components/support/TicketList";
import { getWorkspaceInfo } from "@/lib/api/admin";
import { TICKET_PAGE_SIZE, listTickets } from "@/lib/api/support-tickets";
import { supportDesk } from "@/lib/auth/desk-admin";

async function render(token: string) {
  const [page, workspace] = await Promise.all([
    listTickets(token, { page: 1, pageSize: TICKET_PAGE_SIZE }),
    getWorkspaceInfo(token),
  ]);
  const desk = supportDesk(workspace) ?? "admin";
  return <TicketList initial={page} desk={desk} canCreate={desk === "admin"} />;
}

export default function SupportTicketsPage() {
  return <AdminView load={(token) => render(token)} />;
}

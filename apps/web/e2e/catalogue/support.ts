import { defineModule } from "./types";

export default defineModule({
  key: "support",
  title: "Support tickets",
  done: false,
  cases: [
    { id: "SUPPORT-001", title: "A member raises a ticket from a conversation" },
    { id: "SUPPORT-002", title: "L1 sees new tickets, claims one, works it and escalates to L2" },
    { id: "SUPPORT-003", title: "L2 sees escalated tickets and resolves them" },
    { id: "SUPPORT-004", title: "Support users read the conversation only through the ticket" },
    { id: "SUPPORT-005", title: "Admins see every ticket" },
    { id: "SUPPORT-006", title: "Support users can't open any other admin page or API" },
  ],
});

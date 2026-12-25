import { defineModule } from "./types";

export default defineModule({
  key: "support",
  title: "Support tickets",
  done: true,
  cases: [
    { id: "SUPPORT-001", title: "A member asks for help on a conversation and follows the ticket" },
    { id: "SUPPORT-002", title: "L1 sees new tickets, starts work, and escalates one to L2; or resolves it" },
    { id: "SUPPORT-003", title: "L2 sees escalated tickets, works them and resolves them" },
    { id: "SUPPORT-004", title: "Support users read a conversation only through a ticket they can see" },
    { id: "SUPPORT-005", title: "Admins see every ticket, raise tickets on any activity, and can act at any step" },
    { id: "SUPPORT-006", title: "Support users can't open other admin pages or APIs, or raise tickets; others can't use the desk" },
  ],
});

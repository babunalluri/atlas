import { defineModule } from "./types";

export default defineModule({
  key: "impressions",
  title: "Impressions",
  done: true,
  cases: [
    { id: "IMPRESS-001", title: "Agents and teams with Impressions on learn about each person after their runs (feedback at once) and use it in that person's later runs only; switched off, neither" },
    { id: "IMPRESS-002", title: "Admins create, find, edit and delete impressions and their facts (pages and API): people, targets, lengths, the 30-fact limit, roles, other workspaces" },
    { id: "IMPRESS-003", title: "Learn an impression from one activity, whatever the switch says; nothing new, unreadable answers, flows, guests and other workspaces' activities" },
    { id: "IMPRESS-004", title: "A person sees what agents and teams remember about them in Settings, and makes them forget a fact or everything" },
    { id: "IMPRESS-005", title: "Never learned from previews, scheduled runs, guests (public chat and embeds) or service accounts; a person's own API key counts" },
  ],
});

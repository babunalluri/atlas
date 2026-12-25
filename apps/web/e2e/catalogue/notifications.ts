import { defineModule } from "./types";

export default defineModule({
  key: "notifications",
  title: "Notifications",
  done: true,
  cases: [
    { id: "NOTIFY-001", title: "An admin sends a notification to one person or everyone, seeing who it reaches" },
    { id: "NOTIFY-002", title: "The bell shows what's unread; open one, read all, copy and delete" },
    { id: "NOTIFY-003", title: "Atlas tells people about schedules, support tickets, failures and approvals" },
    { id: "NOTIFY-004", title: "Web push: turn it on in a browser, get pushes there (stand-in push service), turn it off" },
    { id: "NOTIFY-005", title: "Admins list what was sent and the devices, filter, and delete" },
    { id: "NOTIFY-006", title: "Opening a notification goes only to a page inside Atlas" },
  ],
});

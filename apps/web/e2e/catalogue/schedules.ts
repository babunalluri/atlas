import { defineModule } from "./types";

export default defineModule({
  key: "schedules",
  title: "Schedules",
  done: false,
  cases: [
    { id: "SCHEDULES-001", title: "Create a schedule (minutes/hours/daily/weekly/monthly/once, cron for admins) for a team or flow" },
    { id: "SCHEDULES-002", title: "Preview upcoming run times" },
    { id: "SCHEDULES-003", title: "Audience self/users/org; eligible users listed" },
    { id: "SCHEDULES-004", title: "Pause, resume, run now, delete; runs listed with results" },
    { id: "SCHEDULES-005", title: "Personal schedules from workspace Settings; admins may only pause or delete them" },
    { id: "SCHEDULES-006", title: "A scheduled run re-checks the person's access and records a trace" },
    { id: "SCHEDULES-007", title: "A one-time schedule disables itself after running" },
  ],
});

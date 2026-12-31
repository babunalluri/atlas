import { defineModule } from "./types";

export default defineModule({
  key: "schedules",
  title: "Schedules",
  done: true,
  cases: [
    { id: "SCHEDULES-001", title: "Create a schedule for a team or flow at every frequency (minutes/hours/daily/weekly/monthly/once); cron is for admins" },
    { id: "SCHEDULES-002", title: "Preview the next run times before saving" },
    { id: "SCHEDULES-003", title: "Audience: run once, for selected users, or for everyone who holds the task; eligible users listed" },
    { id: "SCHEDULES-004", title: "Pause, resume, run now and delete; each run is listed with its result; a failed run alerts its maker" },
    { id: "SCHEDULES-005", title: "A member schedules a team they use from Settings; admins may only pause or delete it" },
    { id: "SCHEDULES-006", title: "A scheduled run checks the person's access again and records an activity" },
    { id: "SCHEDULES-007", title: "A one-time schedule runs at its time, then switches itself off" },
  ],
});

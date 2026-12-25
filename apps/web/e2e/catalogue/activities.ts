import { defineModule } from "./types";

export default defineModule({
  key: "activities",
  title: "Activities",
  done: false,
  cases: [
    { id: "ACTIVITIES-001", title: "Every run shows up as an activity with channel, status and tokens" },
    { id: "ACTIVITIES-002", title: "Filter and search activities" },
    { id: "ACTIVITIES-003", title: "Open an activity: messages, logs and trace" },
    { id: "ACTIVITIES-004", title: "Export an activity" },
    { id: "ACTIVITIES-005", title: "Stop a running activity; edit its status or label" },
    { id: "ACTIVITIES-006", title: "Members can't read others' activities" },
  ],
});

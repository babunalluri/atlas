import { defineModule } from "./types";

export default defineModule({
  key: "activities",
  title: "Activities",
  done: true,
  cases: [
    { id: "ACTIVITIES-001", title: "Every run shows up as an activity with person, channel (chat, API, wing), agent/team/flow, status (completed, failed, needs input) and tokens" },
    { id: "ACTIVITIES-002", title: "Filter by channel, person, agent/team/flow, wing, status and date; search; pages" },
    { id: "ACTIVITIES-003", title: "Open an activity: transcript, execution details, tokens, logs and feedback" },
    { id: "ACTIVITIES-004", title: "Export an activity" },
    { id: "ACTIVITIES-005", title: "Stop a running activity; rename it (the name sticks through later turns)" },
    { id: "ACTIVITIES-006", title: "Only admins read activities; builders, support and members can't; other organizations see none" },
  ],
});

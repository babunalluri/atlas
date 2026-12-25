import { defineModule } from "./types";

export default defineModule({
  key: "alerts",
  title: "Alerts",
  done: true,
  cases: [
    { id: "ALERTS-001", title: "An admin sets credit thresholds and sees who gets them" },
    { id: "ALERTS-002", title: "Falling to a threshold emails the admins and the platform list (stand-in), and tells admins in the bell, once" },
    { id: "ALERTS-003", title: "Adding credits re-arms the alerts" },
  ],
});

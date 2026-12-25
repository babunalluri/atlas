import { defineModule } from "./types";

export default defineModule({
  key: "alerts",
  title: "Alerts",
  done: false,
  cases: [
    { id: "ALERTS-001", title: "Admin sets credit thresholds and recipients" },
    { id: "ALERTS-002", title: "Crossing a threshold emails admins and ALERT_EMAILS (stand-in) and notifies them once" },
    { id: "ALERTS-003", title: "Alerts re-arm after credits are added" },
  ],
});

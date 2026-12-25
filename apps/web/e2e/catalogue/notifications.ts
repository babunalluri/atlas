import { defineModule } from "./types";

export default defineModule({
  key: "notifications",
  title: "Notifications",
  done: false,
  cases: [
    { id: "NOTIFY-001", title: "Admin sends a notification to people; estimate shows recipients" },
    { id: "NOTIFY-002", title: "The bell shows unread count; open, read all" },
    { id: "NOTIFY-003", title: "Notification types and system notices (schedule, support, alert, approval)" },
    { id: "NOTIFY-004", title: "Web push: subscribe a device (stand-in push service), receive a push, remove the device" },
    { id: "NOTIFY-005", title: "Admin lists devices and batches; deletes a notification" },
    { id: "NOTIFY-006", title: "A notification link opens only an in-app page" },
  ],
});

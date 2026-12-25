import { defineModule } from "./types";

export default defineModule({
  key: "integrations",
  title: "Integrations",
  done: false,
  cases: [
    { id: "INTEGRATIONS-001", title: "Turn connected apps on/off; set allowed redirect origins" },
    { id: "INTEGRATIONS-002", title: "Add an app instance with its own scopes / OAuth app; edit and delete" },
    { id: "INTEGRATIONS-003", title: "A member connects Gmail / Outlook / LinkedIn through the stand-in provider (start link, state, PKCE, cookie)" },
    { id: "INTEGRATIONS-004", title: "The connect link opens only in the browser that asked for it" },
    { id: "INTEGRATIONS-005", title: "An integration tool runs with the person's own connection; send/post always waits for approval" },
    { id: "INTEGRATIONS-006", title: "Disconnect from the workspace; admin removes a connection" },
    { id: "INTEGRATIONS-007", title: "Channels tab: Slack, Telegram and WhatsApp bindings listed" },
  ],
});

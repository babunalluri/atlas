import { defineModule } from "./types";

export default defineModule({
  key: "integrations",
  title: "Integrations",
  done: true,
  cases: [
    { id: "INTEGRATIONS-001", title: "Turn connected apps on and off, and set where a connect may return to" },
    { id: "INTEGRATIONS-002", title: "Scoped connections: their own permissions or OAuth app; edit and delete" },
    { id: "INTEGRATIONS-003", title: "A person connects Gmail, Outlook and LinkedIn with the provider's consent (state, PKCE, deny, narrowed scopes, return origins)" },
    { id: "INTEGRATIONS-004", title: "The connect link opens once, only in the browser that asked for it" },
    { id: "INTEGRATIONS-005", title: "Integration tools act with the running person's own connection; sending, posting and creating events wait for an admin's approval" },
    { id: "INTEGRATIONS-006", title: "People disconnect their own; admins see who connected and can disconnect anyone" },
    { id: "INTEGRATIONS-007", title: "Channels tab: bind Slack, Telegram and WhatsApp to a published team or flow" },
    { id: "INTEGRATIONS-008", title: "Toolkits tab: find a toolkit, add its credential, create its tool with options" },
  ],
});

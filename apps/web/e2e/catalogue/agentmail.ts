import { defineModule } from "./types";

export default defineModule({
  key: "agentmail",
  title: "AgentMail",
  done: false,
  cases: [
    { id: "AGENTMAIL-001", title: "Platform admin links an inbox to an org with a published team or flow" },
    { id: "AGENTMAIL-002", title: "An inbound email (signed stand-in webhook) is answered in the same thread" },
    { id: "AGENTMAIL-003", title: "An unsigned or wrongly signed webhook is refused" },
    { id: "AGENTMAIL-004", title: "AgentMail tools: recent, read; send and reply wait for approval" },
  ],
});

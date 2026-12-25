import { defineModule } from "./types";

export default defineModule({
  key: "workspace",
  title: "Workspace (members)",
  done: false,
  cases: [
    { id: "WORKSPACE-001", title: "A member sees their assigned wings, teams and flows and searches them" },
    { id: "WORKSPACE-002", title: "Chat with a team / flow: streamed answer, markdown, images as links" },
    { id: "WORKSPACE-003", title: "Sessions: list, reopen, delete; feedback on an answer" },
    { id: "WORKSPACE-004", title: "Raise a support ticket from a conversation" },
    { id: "WORKSPACE-005", title: "Settings: profile, password, vault values, personal schedules, devices, notifications, integrations, impressions, memory" },
    { id: "WORKSPACE-006", title: "My traces: list and open my own runs" },
    { id: "WORKSPACE-007", title: "Another organization's workspace URL moves the person to their own" },
  ],
});

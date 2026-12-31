import { defineModule } from "./types";

export default defineModule({
  key: "flows",
  title: "Flows",
  done: true,
  cases: [
    { id: "FLOWS-001", title: "Create a flow with steps (agent, team, parallel agents, tool), reorder and check them, publish it; who may build" },
    { id: "FLOWS-002", title: "Clone, versions (view, restore live, edit as draft), delete a flow; one with conversations stays" },
    { id: "FLOWS-003", title: "Give a flow to workspace people only; they run it and open its chat, others can't" },
    { id: "FLOWS-004", title: "Run a flow: each step gets the one before's output; run it or its team steps from the chat" },
    { id: "FLOWS-005", title: "A flow step that needs approval pauses the flow; approving or rejecting lets it go on" },
    { id: "FLOWS-006", title: "Stop a running flow (chat and API), and reconnect to one still running" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "flows",
  title: "Flows",
  done: false,
  cases: [
    { id: "FLOWS-001", title: "Create a flow with steps (agent, team, parallel agents, tool), publish it" },
    { id: "FLOWS-002", title: "Clone, versions, restore, delete a flow" },
    { id: "FLOWS-003", title: "Assign a flow to workspace people only (other organizations' people are refused)" },
    { id: "FLOWS-004", title: "Run a flow step by step in the workspace and see each step's output" },
    { id: "FLOWS-005", title: "A flow step that needs approval pauses and resumes" },
    { id: "FLOWS-006", title: "Cancel a running flow" },
  ],
});

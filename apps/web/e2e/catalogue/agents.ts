import { defineModule } from "./types";

export default defineModule({
  key: "agents",
  title: "Agents",
  done: true,
  cases: [
    { id: "AGENTS-001", title: "Create an agent (draft opens), set goal, expected output, instructions, model, tools; publish" },
    { id: "AGENTS-002", title: "Output schema: the agent answers in the schema (scripted model)" },
    { id: "AGENTS-003", title: "Tool-call limit stops a run after the limit" },
    { id: "AGENTS-004", title: "Test run from the builder: the saved draft or the live version (needs build access)" },
    { id: "AGENTS-005", title: "AI agent generator (scripted model)" },
    { id: "AGENTS-006", title: "Categories filter; catalog search" },
    { id: "AGENTS-007", title: "Clone, versions, restore, delete an agent" },
    { id: "AGENTS-008", title: "Run an agent through the API (owner-only session; stop, reconnect); agents have no chat page or embed" },
    { id: "AGENTS-009", title: "An agent calls a tool (#tool) and uses its result" },
    { id: "AGENTS-010", title: "Approval-required tool pauses the agent run until resolved" },
  ],
});

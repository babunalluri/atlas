import { defineModule } from "./types";

export default defineModule({
  key: "agents",
  title: "Agents",
  done: false,
  cases: [
    { id: "AGENTS-001", title: "Create an agent (draft opens), set goal, expected output, instructions, model, tools; publish" },
    { id: "AGENTS-002", title: "Output schema: the agent answers in the schema (scripted model)" },
    { id: "AGENTS-003", title: "Tool-call limit stops a run after the limit" },
    { id: "AGENTS-004", title: "Test run from the builder (preview needs build access)" },
    { id: "AGENTS-005", title: "AI agent generator (scripted model)" },
    { id: "AGENTS-006", title: "Categories filter; catalog search" },
    { id: "AGENTS-007", title: "Clone, versions, restore, delete an agent" },
    { id: "AGENTS-008", title: "Run an agent in the workspace chat; the session is listed and can be reopened" },
    { id: "AGENTS-009", title: "An agent calls a tool (#tool) and uses its result" },
    { id: "AGENTS-010", title: "Approval-required tool pauses the agent run until resolved" },
  ],
});

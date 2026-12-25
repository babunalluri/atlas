import { defineModule } from "./types";

export default defineModule({
  key: "labs",
  title: "Evaluations, learnings, metrics and approvals",
  done: false,
  cases: [
    { id: "LABS-001", title: "Evaluations: create, run, view results, delete" },
    { id: "LABS-002", title: "Learnings: list, add, edit, delete (own organization only)" },
    { id: "LABS-003", title: "Metrics: view and refresh" },
    { id: "LABS-004", title: "Approvals: list pending, approve and reject" },
    { id: "LABS-005", title: "Traces API lists the organization's runs" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "teams",
  title: "Teams",
  done: true,
  cases: [
    { id: "TEAMS-001", title: "Create a team (draft opens), edit members, instructions, model and settings, publish" },
    { id: "TEAMS-002", title: "Lite mode team: answers directly, without member agents" },
    { id: "TEAMS-003", title: "Save as template, use a template, delete a template" },
    { id: "TEAMS-004", title: "AI team generator and rephrase (scripted model)" },
    { id: "TEAMS-005", title: "Convert a team to an agent" },
    { id: "TEAMS-006", title: "Clone a team; versions list, view and restore" },
    { id: "TEAMS-007", title: "Run a published team in the workspace chat and get the scripted answer (streamed)" },
    { id: "TEAMS-008", title: "A team tool that needs approval pauses the run; approving resumes it, rejecting stops it" },
    { id: "TEAMS-009", title: "Cancel a running team run" },
    { id: "TEAMS-010", title: "Delete a team" },
    { id: "TEAMS-011", title: "Team access: assign to people; unassigned members can't run or open it; hidden teams stay off lists" },
    { id: "TEAMS-012", title: "Team catalog search and paging" },
  ],
});

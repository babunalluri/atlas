import { defineModule } from "./types";

export default defineModule({
  key: "wings",
  title: "Wings and custom dashboards",
  done: true,
  cases: [
    { id: "WINGS-001", title: "Create, edit, duplicate and delete a wing" },
    { id: "WINGS-002", title: "Assign teams, flows and tools to a wing (in order); assign users (admins only) and a department" },
    { id: "WINGS-003", title: "Members see only wings assigned to them in their workspace" },
    { id: "WINGS-004", title: "Create a dashboard with HTML/JS (React served by Atlas at /vendor/react.js); it renders sandboxed in the workspace" },
    { id: "WINGS-005", title: "Dashboard versions: every save is a version; restore an old one" },
    { id: "WINGS-006", title: "A dashboard calls a team, a flow, an agent and a tool through the bridge and shows the result" },
    { id: "WINGS-007", title: "A dashboard can't reach the network, Atlas's page, storage or cookies on its own, load other Atlas scripts, or open dialogs, windows or frames" },
    { id: "WINGS-008", title: "Wing API: list wings, call a tool, run a team and a flow with an API key (/v1/wings)" },
    { id: "WINGS-009", title: "A member can't open a wing or dashboard not assigned to them (UI and API)" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "impressions",
  title: "Impressions",
  done: false,
  cases: [
    { id: "IMPRESS-001", title: "Turn impressions on for an agent/team; it learns about a person after runs (scripted model)" },
    { id: "IMPRESS-002", title: "Admin lists impressions and people, adds, edits and deletes facts" },
    { id: "IMPRESS-003", title: "Learn an impression from an activity" },
    { id: "IMPRESS-004", title: "A person sees and forgets their own impressions in Settings" },
    { id: "IMPRESS-005", title: "Never learned for previews, scheduled runs, guests or embed visitors" },
  ],
});

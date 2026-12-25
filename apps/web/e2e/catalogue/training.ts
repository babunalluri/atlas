import { defineModule } from "./types";

export default defineModule({
  key: "training",
  title: "Training",
  done: true,
  cases: [
    { id: "TRAINING-001", title: "Analyse an activity: the model reads the conversation and its feedback and drafts up to five examples; what can't be analysed" },
    { id: "TRAINING-002", title: "Review examples under an analysis and on the Examples tab: add, filter, approve, edit, bulk approve and delete, page through; kept to their workspace" },
    { id: "TRAINING-003", title: "Approved examples guide later runs on similar questions (keywords or meaning, at most N, on/off, teams); drafts and other agents' don't" },
    { id: "TRAINING-004", title: "Embed examples and remove embeddings; try a message to see which examples would guide the run" },
    { id: "TRAINING-005", title: "Guide-runs setting and examples per run; agents and teams with activity counts, wings, finding one, paging" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "training",
  title: "Training",
  done: false,
  cases: [
    { id: "TRAINING-001", title: "Analyse an activity: drafts up to five examples with corrections (scripted model)" },
    { id: "TRAINING-002", title: "Approve, edit, reject, bulk-approve and bulk-delete examples" },
    { id: "TRAINING-003", title: "Approved examples guide later runs (retrieved by question)" },
    { id: "TRAINING-004", title: "Embed examples; search examples" },
    { id: "TRAINING-005", title: "Training settings and targets" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "platformsecrets",
  title: "Platform secrets",
  done: false,
  cases: [
    { id: "PSECRETS-001", title: "Platform admin creates, edits and deletes platform values for platform tools" },
    { id: "PSECRETS-002", title: "Org override only where allowed" },
    { id: "PSECRETS-003", title: "Org admins can't see or change platform secrets" },
  ],
});

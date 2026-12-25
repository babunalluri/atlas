import { defineModule } from "./types";

export default defineModule({
  key: "memory",
  title: "Memory",
  done: false,
  cases: [
    { id: "MEMORY-001", title: "Create memory groups (cap 20) with their settings" },
    { id: "MEMORY-002", title: "Agents learn personal facts and recall shared + own facts (scripted model)" },
    { id: "MEMORY-003", title: "'For everyone' facts become share requests; admin approves or rejects" },
    { id: "MEMORY-004", title: "Admin adds, edits, outdates, restores and deletes facts; entities and audit listed" },
    { id: "MEMORY-005", title: "A person sees and deletes their own memories in Settings" },
    { id: "MEMORY-006", title: "Personal memories tab (Agno memories): list, add, edit, delete, optimize (needs credits)" },
  ],
});

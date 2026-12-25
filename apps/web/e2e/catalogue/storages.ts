import { defineModule } from "./types";

export default defineModule({
  key: "storages",
  title: "Storages",
  done: false,
  cases: [
    { id: "STORAGES-001", title: "Create a storage, add tables, fields and indexes" },
    { id: "STORAGES-002", title: "Add, edit, read and delete records; query with the storage language" },
    { id: "STORAGES-003", title: "The 50-storage cap holds" },
    { id: "STORAGES-004", title: "An agent with the storage switch reads and writes (scope all/selected, can write)" },
    { id: "STORAGES-005", title: "A Python tool reaches storage directly with no agent" },
    { id: "STORAGES-006", title: "Delete a table and a storage" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "storages",
  title: "Storages",
  done: true,
  cases: [
    { id: "STORAGES-001", title: "Create a storage on the page and through the API: names, quotas, tables, fields of every type, indexes; builders yes, members no; other workspaces never" },
    { id: "STORAGES-002", title: "Add, edit, read and delete records (schemafull checks, unique indexes, size, depth and quota limits, paging); query with the storage language on the page and through the API" },
    { id: "STORAGES-003", title: "At most 50 storages, 200 tables, 100 fields and 20 indexes; quotas, settings, switching a storage off, search" },
    { id: "STORAGES-004", title: "An agent or team with the Storage switch reads and, when allowed, writes; all storages or the chosen ones; never table changes; foreign storages refused" },
    { id: "STORAGES-005", title: "A Python tool reaches its chosen storages through self.storage when called straight through a wing’s API, no agent; others and switched-off ones refused with a clear error" },
    { id: "STORAGES-006", title: "Delete a table and a storage, confirmed, with everything in them; agents lose them; the name can be used again" },
  ],
});

import { defineModule } from "./types";

export default defineModule({
  key: "isolation",
  title: "Tenant isolation",
  done: false,
  cases: [
    { id: "ISOLATION-001", title: "For every resource, another organization's admin gets 404 on read, update and delete by id" },
    { id: "ISOLATION-002", title: "Members get 403 on every admin API" },
    { id: "ISOLATION-003", title: "Builders get 403 on people, billing, alerts, keys and platform APIs" },
    { id: "ISOLATION-004", title: "Support users get 403 on everything but the desk" },
    { id: "ISOLATION-005", title: "Org admins get 403 on every platform API" },
  ],
});

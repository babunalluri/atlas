import { defineModule } from "./types";

export default defineModule({
  key: "secrets",
  title: "Secrets and variables",
  done: false,
  cases: [
    { id: "SECRETS-001", title: "Create, edit and delete org variables and secrets; secrets are write-only" },
    { id: "SECRETS-002", title: "Platform variables listed for org admins as allowed" },
    { id: "SECRETS-003", title: "A Python tool reads only the names its code mentions" },
    { id: "SECRETS-004", title: "Builders manage secrets and variables" },
  ],
});

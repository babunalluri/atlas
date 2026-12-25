import { defineModule } from "./types";

export default defineModule({
  key: "llms",
  title: "LLMs",
  done: true,
  cases: [
    { id: "LLMS-001", title: "List providers; add a workspace LLM, set it as default and lite default (exclusive; new agents and AI helpers use them); turn off; nicknames unique" },
    { id: "LLMS-002", title: "Test an LLM connection before and after saving; workspace credential fallback; failures kept without the key" },
    { id: "LLMS-003", title: "Edit, duplicate and delete an LLM; the saved key is never shown" },
    { id: "LLMS-004", title: "A base URL must be HTTPS on an allowlisted host; private addresses are refused" },
    { id: "LLMS-005", title: "Agents use a workspace LLM (llm:<id>) for their runs" },
    { id: "LLMS-006", title: "Changing the base URL requires the key again" },
    { id: "LLMS-007", title: "Builders manage models; members can't; another organization can't see or use them" },
  ],
});

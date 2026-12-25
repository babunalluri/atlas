import { defineModule } from "./types";

export default defineModule({
  key: "tools",
  title: "Tools",
  done: false,
  cases: [
    { id: "TOOLS-001", title: "Tool catalog: providers, categories, toolkits listed" },
    { id: "TOOLS-002", title: "Create a REST tool to an allowlisted host; validate; test it against the test website" },
    { id: "TOOLS-003", title: "A REST tool to a host outside the allowlist or a private address is refused" },
    { id: "TOOLS-004", title: "Create a Python tool; validate source; publish; versions and restore" },
    { id: "TOOLS-005", title: "Run a Python tool in the sandbox (Test panel and direct run)" },
    { id: "TOOLS-006", title: "Python tool storage access (self.storage) and variables (self.pv) in a direct run" },
    { id: "TOOLS-007", title: "Per-function approval for Python tools" },
    { id: "TOOLS-008", title: "MCP tool: discover a stand-in MCP server's tools; a redirect away is refused" },
    { id: "TOOLS-009", title: "AI Python tool generator (scripted model)" },
    { id: "TOOLS-010", title: "Clone and delete a tool; capabilities and functions listed" },
    { id: "TOOLS-011", title: "Sandbox packages list (platform)" },
  ],
});

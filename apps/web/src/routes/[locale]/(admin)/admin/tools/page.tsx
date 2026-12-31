import { ToolList } from "@/components/tool-builder/ToolList";
import { listToolDefinitions } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const tools = await listToolDefinitions(token);
  return <ToolList tools={tools} />;
}

export default function ToolsPage() {
  return <AdminView load={(token) => render(token)} />;
}

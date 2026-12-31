import { McpServerPanel } from "@/components/security/McpServerPanel";
import { getMcpServerSettings } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const settings = await getMcpServerSettings(token);
  return <McpServerPanel initial={settings} />;
}

export default function McpServerPage() {
  return <AdminView load={(token) => render(token)} />;
}

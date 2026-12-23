import { ToolEditor } from "@/components/tool-builder/ToolEditor";
import { getToolDefinition, listCredentials } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  params,
}: {
  params: { toolId: string };
}) {
  const { toolId } = params;
  const [tool, credentials] = await Promise.all([
    getToolDefinition(token, toolId),
    listCredentials(token),
  ]);
  return <ToolEditor initial={tool} credentials={credentials} />;
}

export default function ToolEditorPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}

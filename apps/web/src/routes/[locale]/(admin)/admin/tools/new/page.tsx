import { ToolEditor } from "@/components/tool-builder/ToolEditor";
import { listCredentials } from "@/lib/api/admin";
import type { ToolDefinition } from "@/lib/api/types";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

const CREATE_KINDS = new Set<ToolDefinition["kind"]>([
  "http",
  "openapi",
  "tenant_python",
  "mcp",
]);

const CREATE_FAMILIES = new Set(["api", "python", "mcp"]);

async function render(token: string, {
  searchParams,
}: {
  searchParams: { kind?: string; family?: string };
}) {
  const params = searchParams;
  const kindParam = params.kind;
  const familyParam = params.family;
  const defaultKind =
    kindParam && CREATE_KINDS.has(kindParam as ToolDefinition["kind"])
      ? (kindParam as ToolDefinition["kind"])
      : undefined;
  const defaultFamily =
    familyParam && CREATE_FAMILIES.has(familyParam) ? familyParam : undefined;
  const credentials = await listCredentials(token);
  return (
    <ToolEditor
      credentials={credentials}
      defaultKind={defaultKind}
      defaultFamily={defaultFamily}
    />
  );
}

export default function NewToolPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, { searchParams: Object.fromEntries(searchParams) as never })} />;
}

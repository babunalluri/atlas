import { ApiKeyList } from "@/components/api-keys/ApiKeyList";
import { AdminView } from "@/components/layout/AdminView";
import { listApiKeys, listKeySubjects } from "@/lib/api/api-keys";
import { listWings } from "@/lib/api/wings";
import type { PageProps } from "@/lib/router";

async function render(token: string, startNew: boolean, accountId: string | null) {
  const [keys, subjects, wings] = await Promise.all([
    listApiKeys(token),
    listKeySubjects(token).catch(() => []),
    listWings(token, { status: "active" }).then((page) => page.items, () => []),
  ]);
  return (
    <ApiKeyList
      initialKeys={keys}
      subjects={subjects}
      wings={wings}
      startNew={startNew}
      startAccountId={accountId}
    />
  );
}

export default function ApiKeysPage({ searchParams }: PageProps) {
  const startNew = searchParams.get("new") === "1";
  const accountId = searchParams.get("account");
  return <AdminView load={(token) => render(token, startNew, accountId)} />;
}

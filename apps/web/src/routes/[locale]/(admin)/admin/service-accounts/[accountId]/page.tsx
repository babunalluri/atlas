import { AdminView } from "@/components/layout/AdminView";
import { ServiceAccountEditor } from "@/components/users/ServiceAccountEditor";
import { ApiError } from "@/lib/agentos/client";
import {
  getServiceAccount,
  getServiceAccountWings,
  listServiceAccountKeys,
} from "@/lib/api/api-keys";
import { listDepartments } from "@/lib/api/wings";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, accountId: string, justCreated: boolean) {
  const account = await getServiceAccount(token, accountId).catch((reason: unknown) => {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) {
      return notFound();
    }
    throw reason;
  });
  const [departments, wingAccess, keys] = await Promise.all([
    listDepartments(token).catch(() => []),
    getServiceAccountWings(token, account.id).catch(() => null),
    listServiceAccountKeys(token, account.id).catch(() => []),
  ]);
  return (
    <ServiceAccountEditor
      key={account.id}
      mode="edit"
      initial={account}
      departments={departments}
      wingAccess={wingAccess}
      keys={keys}
      justCreated={justCreated}
    />
  );
}

export default function ServiceAccountPage({
  params,
  searchParams,
}: PageProps<{ accountId: string }>) {
  const justCreated = searchParams.get("created") === "1";
  return <AdminView load={(token) => render(token, params.accountId, justCreated)} />;
}

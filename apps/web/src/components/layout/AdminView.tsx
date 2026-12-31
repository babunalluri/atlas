import type { ReactNode } from "react";

import { AdminPageSkeleton } from "@/components/layout/AdminPageSkeleton";
import { AsyncView } from "@/lib/router/AsyncView";

/** Admin screen that loads its data with the signed-in user's token. */
export function AdminView({ load }: { load: (token: string) => Promise<ReactNode> }) {
  return <AsyncView load={load} fallback={<AdminPageSkeleton />} />;
}

import type { ReactNode } from "react";

import { Loaded } from "@/lib/router/Loaded";

/**
 * A screen whose content needs data first: `load` fetches and returns the
 * finished element. It may call `notFound()` or `redirect()`.
 */
export function AsyncView({
  load,
  auth = true,
  fallback = null,
}: {
  load: (token: string) => Promise<ReactNode>;
  auth?: boolean;
  fallback?: ReactNode;
}) {
  return (
    <Loaded load={load} auth={auth} fallback={fallback}>
      {(view) => view}
    </Loaded>
  );
}

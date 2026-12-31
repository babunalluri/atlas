import { WingWorkspace } from "@/components/wings/WingWorkspace";
import type { PageProps } from "@/lib/router";

/** A wing in the person's workspace, showing its custom dashboards. */
export default function WingPage({ params }: PageProps<{ tenantSlug: string; wingId: string }>) {
  return <WingWorkspace tenantSlug={params.tenantSlug} wingId={params.wingId} />;
}

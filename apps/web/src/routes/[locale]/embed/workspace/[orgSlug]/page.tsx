import { EmbeddedWorkspace } from "@/components/embed/EmbeddedWorkspace";
import type { PageProps } from "@/lib/router";

/** An organization's workspace framed inside its own app (Organizations → Embed). */
export default function EmbeddedWorkspacePage({ params }: PageProps<{ orgSlug: string }>) {
  return <EmbeddedWorkspace org={params.orgSlug} />;
}

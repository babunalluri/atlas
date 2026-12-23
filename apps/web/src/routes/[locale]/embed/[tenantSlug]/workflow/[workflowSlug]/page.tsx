import { CustomerChat } from "@/components/chat/CustomerChat";
import { getPublicWorkflowSurface } from "@/lib/api/admin";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

export default function EmbedWorkflowChatPage({
  params,
}: PageProps<{ tenantSlug: string; workflowSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const surface = await getPublicWorkflowSurface(params.tenantSlug, params.workflowSlug).catch(() =>
          notFound(),
        );
        return <CustomerChat surface={surface} embedded />;
      }}
    />
  );
}

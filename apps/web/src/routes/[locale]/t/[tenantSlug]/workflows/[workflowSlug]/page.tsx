import { CustomerChat } from "@/components/chat/CustomerChat";
import { getWorkflowChatSurface } from "@/lib/api/chat-surface";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

export default function CustomerWorkflowPage({
  params,
}: PageProps<{ tenantSlug: string; workflowSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const surface = await getWorkflowChatSurface(params.tenantSlug, params.workflowSlug).catch(() =>
          notFound(),
        );
        return <CustomerChat surface={surface} />;
      }}
    />
  );
}

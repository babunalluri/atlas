import { CustomerChat } from "@/components/chat/CustomerChat";
import { getTeamChatSurface } from "@/lib/api/chat-surface";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

export default function CustomerTeamChatPage({
  params,
}: PageProps<{ tenantSlug: string; teamSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const surface = await getTeamChatSurface(params.tenantSlug, params.teamSlug).catch(() =>
          notFound(),
        );
        return <CustomerChat surface={surface} />;
      }}
    />
  );
}

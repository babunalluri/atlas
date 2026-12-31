import { CustomerChat } from "@/components/chat/CustomerChat";
import { getPublicTeamChatSurface } from "@/lib/api/admin";
import { AsyncView, notFound, type PageProps } from "@/lib/router";

export default function EmbedTeamChatPage({
  params,
}: PageProps<{ tenantSlug: string; teamSlug: string }>) {
  return (
    <AsyncView
      auth={false}
      load={async () => {
        const surface = await getPublicTeamChatSurface(params.tenantSlug, params.teamSlug).catch(() =>
          notFound(),
        );
        return <CustomerChat surface={surface} embedded />;
      }}
    />
  );
}

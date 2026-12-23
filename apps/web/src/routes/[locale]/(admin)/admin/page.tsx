import { redirect } from "@/i18n/navigation";
import type { PageProps } from "@/lib/router";


export default function AdminIndexPage({ params }: PageProps<{ locale: string }>) {
  redirect({ href: "/admin/teams", locale: params.locale });
}

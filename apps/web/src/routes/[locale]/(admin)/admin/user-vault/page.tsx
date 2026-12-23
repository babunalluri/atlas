import { redirect } from "@/i18n/navigation";
import type { PageProps } from "@/lib/router";

/** Secrets & Variables live on each user form under Users. */
export default function AdminUserVaultRedirect({ params }: PageProps<{ locale: string }>) {
  redirect({ href: "/admin/users", locale: params.locale });
}

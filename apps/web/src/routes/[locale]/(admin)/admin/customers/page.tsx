import { redirect } from "@/i18n/navigation";
import type { PageProps } from "@/lib/router";

/** Verified public/email customers are out of scope; old bookmarks land on Users. */
export default function CustomersPage({ params }: PageProps<{ locale: string }>) {
  redirect({ href: "/admin/users", locale: params.locale });
}

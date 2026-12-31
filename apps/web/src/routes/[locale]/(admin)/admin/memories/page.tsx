import { redirectTo, type PageProps } from "@/lib/router";

/** Personal memories now live as a tab of the Memory page. */
export default function MemoriesPage({ params }: PageProps<{ locale: string }>) {
  redirectTo(`/${params.locale}/admin/memory?tab=personal`);
}

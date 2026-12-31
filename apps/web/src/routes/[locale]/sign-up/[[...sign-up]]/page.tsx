import { redirectTo, type PageProps } from "@/lib/router";

/**
 * Atlas has no self sign-up: an admin adds people, who get an invite link.
 * Old /sign-up links open the sign-in dialog instead.
 */
export default function SignUpPage({ params, searchParams }: PageProps<{ locale: string }>) {
  const dest = new URLSearchParams({ signin: "1" });
  const callbackUrl = searchParams.get("callbackUrl");
  if (callbackUrl) dest.set("callbackUrl", callbackUrl);
  redirectTo(`/${params.locale}?${dest.toString()}`);
}

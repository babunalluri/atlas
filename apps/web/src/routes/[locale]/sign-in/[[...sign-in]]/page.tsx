import { redirectTo, type PageProps } from "@/lib/router";

/** Old /sign-in links open the home page with the Atlas sign-in dialog. */
export default function SignInPage({ params, searchParams }: PageProps<{ locale: string }>) {
  const callbackUrl =
    searchParams.get("callbackUrl") || searchParams.get("redirect_url") || searchParams.get("next");
  const dest = new URLSearchParams({ signin: "1" });
  if (callbackUrl) dest.set("callbackUrl", callbackUrl);
  redirectTo(`/${params.locale}?${dest.toString()}`);
}

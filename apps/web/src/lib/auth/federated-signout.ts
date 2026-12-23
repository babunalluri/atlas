import { atlasSignedOutHomePath } from "@/lib/auth/sign-out";
import { signOut } from "@/lib/auth/session";

/**
 * End the session (the API revokes it, so its access tokens stop working,
 * and clears the refresh cookie) and land on the signed-out locale home with a full page load, so
 * no signed-in screen survives in memory.
 */
export async function signOutFederated(callbackUrl = "/"): Promise<void> {
  const home = atlasSignedOutHomePath(callbackUrl);
  await signOut();
  if (typeof window !== "undefined") {
    window.location.replace(home);
  }
}

export { atlasSignedOutHomePath };

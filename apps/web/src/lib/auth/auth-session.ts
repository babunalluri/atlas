/** Session shape shared by the session store and account UI. */

export type AtlasClientSession = {
  user?: {
    id?: string;
    name?: string | null;
    email?: string | null;
    image?: string | null;
  };
  accessToken?: string;
  idToken?: string;
  orgId?: string;
  orgRole?: string;
  error?: string;
  endSessionUrl?: string;
  /** Set when a platform admin signed in as this person through Support Mode. */
  support?: SupportSessionInfo;
};

export type SupportSessionInfo = {
  /** The platform admin who started it. */
  by: string;
  target: "user" | "admin";
  /** ISO time the session ends at the latest. */
  endsAt: string | null;
};

export function sessionLooksSignedIn(
  session: AtlasClientSession | null | undefined,
): boolean {
  if (!session) return false;
  return Boolean(
    session.accessToken ||
      session.user?.email ||
      session.user?.name ||
      session.user?.id,
  );
}

export type AuthSessionStatus = "loading" | "authenticated" | "unauthenticated";

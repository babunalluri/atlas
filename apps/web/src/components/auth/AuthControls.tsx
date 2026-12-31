import { useSession } from "@/lib/auth/session";
import { AccountSecurityButton } from "@/components/auth/AccountSecurityDialog";
import { useLocale, useTranslations } from "use-intl";

import { UserIdentityChip } from "@/components/auth/UserIdentityChip";
import { Button } from "@/components/ui/Button";
import { SignOutIcon } from "@/components/ui/icons";
import {
  sessionLooksSignedIn,
} from "@/lib/auth/auth-session";
import { signOutFederated } from "@/lib/auth/federated-signout";
import { devAuth } from "@/lib/env";

function devAuthEnabled(): boolean {
  return devAuth();
}

export function AuthControls() {
  const t = useTranslations("common");
  const locale = useLocale();
  const { data: session, status } = useSession();

  if (status === "loading") {
    return (
      <span className="rounded-md border border-line bg-raised px-3 py-2 text-sm text-slate-muted">
        {t("loading")}
      </span>
    );
  }

  // Admin-only control: never render Sign in. Missing session is a redirect.
  if (!sessionLooksSignedIn(session) && !devAuthEnabled()) {
    return (
      <span className="rounded-md border border-line bg-raised px-3 py-2 text-sm text-slate-muted">
        {t("loading")}
      </span>
    );
  }

  return (
    <div className="flex min-w-0 items-center gap-2">
      <UserIdentityChip user={session?.user} />
      <AccountSecurityButton />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        icon={<SignOutIcon />}
        onClick={() => void signOutFederated(`/${locale}`)}
      >
        {t("signOut")}
      </Button>
    </div>
  );
}

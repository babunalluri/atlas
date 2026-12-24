import { useState } from "react";

import { signOut, useSession, useSupportSession } from "@/lib/auth/session";

function clock(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? ""
    : at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/**
 * Always on screen while a platform admin is signed in as someone through Support Mode,
 * so nobody forgets whose account this window is using.
 */
export function SupportBanner({ locale }: { locale: string }) {
  const support = useSupportSession();
  if (!support) return null;
  return <Banner locale={locale} by={support.by} endsAt={support.endsAt} />;
}

function Banner({ locale, by, endsAt }: { locale: string; by: string; endsAt: string | null }) {
  const { data } = useSession();
  const [busy, setBusy] = useState(false);
  const who = data?.user?.email ?? data?.user?.name ?? "this person";
  const ends = clock(endsAt);

  async function end() {
    setBusy(true);
    await signOut();
    window.location.assign(`/${locale}`);
  }

  return (
    <div
      role="status"
      aria-label="Support session"
      className="fixed inset-x-0 bottom-0 z-[100] flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-amber/40 bg-amber px-4 py-2 text-sm text-[#1c1917] shadow-lg"
    >
      <span className="font-semibold">Support Mode</span>
      <span>
        Signed in as <strong>{who}</strong>
        {by ? ` by ${by}` : ""}
        {ends ? ` · ends at ${ends}` : ""}
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={() => void end()}
        className="rounded-md border border-black/30 bg-white/70 px-2.5 py-0.5 text-xs font-medium hover:bg-white disabled:opacity-60"
      >
        {busy ? "Ending…" : "End support session"}
      </button>
    </div>
  );
}

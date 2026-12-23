import { useEffect, useState } from "react";

import { Link, useRouter } from "@/i18n/navigation";
import { ChatAccountBar } from "@/components/chat/ChatAccountBar";
import { useSurfaceTheme } from "@/components/layout/ThemeToggle";
import { BackLink } from "@/components/ui/BackLink";
import { WingDashboardFrame } from "@/components/wings/WingDashboardFrame";
import { WingAvatar } from "@/components/wings/WingList";
import { formatApiError } from "@/lib/agentos/client";
import {
  listAvailableWings,
  listMyWingDashboards,
  openMyWingDashboard,
  type AvailableWing,
  type Dashboard,
  type DashboardSummary,
} from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";

/** One wing in a person's workspace: its dashboards, or its teams and workflows. */
export function WingWorkspace({ tenantSlug, wingId }: { tenantSlug: string; wingId: string }) {
  const router = useRouter();
  const search = useSearchParams();
  const { getAccessToken, isLoaded, isSignedIn } = useAgentOsToken();
  const { theme, dark, changeTheme } = useSurfaceTheme("workspace");
  const [wing, setWing] = useState<AvailableWing | null>(null);
  const [dashboards, setDashboards] = useState<DashboardSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(search.get("d"));
  const [active, setActive] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const home = `/t/${tenantSlug}/chat`;
  const here = `/t/${tenantSlug}/wings/${wingId}`;

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      router.replace(`/sign-in?redirect_url=${encodeURIComponent(here)}`);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const token = await getAccessToken();
        const wings = await listAvailableWings(token);
        const found = wings.find((w) => w.id === wingId || w.slug === wingId) ?? null;
        if (cancelled) return;
        setWing(found);
        if (!found) {
          setLoading(false);
          return;
        }
        const rows = await listMyWingDashboards(token, found.id);
        if (cancelled) return;
        setDashboards(rows);
        setActiveId((current) =>
          current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? null),
        );
        setError(null);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not open this wing"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken, here, isLoaded, isSignedIn, router, wingId]);

  useEffect(() => {
    if (!wing || !activeId) {
      setActive(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const dashboard = await openMyWingDashboard(await getAccessToken(), wing.id, activeId);
        if (!cancelled) setActive(dashboard);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not open this dashboard"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, getAccessToken, wing]);

  function choose(id: string) {
    setActiveId(id);
    setActive(null);
    router.replace(`${here}?d=${encodeURIComponent(id)}`, { scroll: false });
  }

  return (
    <main
      data-theme={dark ? "dark" : undefined}
      className="app-canvas flex h-screen flex-col text-ink"
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-line bg-raised/70 px-4 py-2">
        <BackLink href={home} label="Back to workspace" />
        {wing ? <WingAvatar wing={wing} /> : null}
        <div className="min-w-0">
          <h1 className="truncate font-display text-lg font-semibold tracking-tight">
            {wing?.name ?? (loading ? "Loading…" : "Wing")}
          </h1>
          {wing?.designation ? (
            <p className="truncate text-xs text-slate-muted">{wing.designation}</p>
          ) : null}
        </div>
        {dashboards.length > 1 ? (
          <nav className="ml-2 flex flex-wrap gap-1" role="tablist" aria-label="Dashboards">
            {dashboards.map((row) => (
              <button
                key={row.id}
                type="button"
                role="tab"
                aria-selected={row.id === activeId}
                onClick={() => choose(row.id)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-sm transition",
                  row.id === activeId
                    ? "bg-teal/12 font-medium text-teal"
                    : "text-slate-muted hover:bg-mist hover:text-ink",
                )}
              >
                {row.name}
              </button>
            ))}
          </nav>
        ) : null}
        <div className="ml-auto">
          <ChatAccountBar
            tenantSlug={tenantSlug}
            signInRedirect={here}
            theme={theme}
            onThemeChange={changeTheme}
          />
        </div>
      </header>

      {error ? (
        <div className="m-4 rounded-xl border border-amber/40 bg-amber/10 px-4 py-3 text-sm text-amber">
          {error}
        </div>
      ) : null}

      {!loading && !wing && !error ? (
        <div className="m-auto max-w-md p-6 text-center">
          <p className="font-display text-xl font-semibold">This wing isn&apos;t available</p>
          <p className="mt-2 text-sm text-slate-muted">
            It may be inactive, or you may not hold it. Ask your administrator.
          </p>
          <Link href={home} className="mt-4 inline-block text-sm font-semibold text-teal">
            Back to workspace
          </Link>
        </div>
      ) : null}

      {wing && active ? (
        <div className="min-h-0 flex-1">
          <WingDashboardFrame
            key={`${active.id}:${active.version}`}
            html={active.html}
            wing={{ id: wing.id, slug: wing.slug, name: wing.name }}
            dashboard={{ id: active.id, name: active.name, version: active.version }}
            targets={active.allowedTargets}
          />
        </div>
      ) : null}

      {wing && !loading && dashboards.length === 0 ? (
        <WingOverview wing={wing} tenantSlug={tenantSlug} />
      ) : null}
    </main>
  );
}

function WingOverview({ wing, tenantSlug }: { wing: AvailableWing; tenantSlug: string }) {
  const runnable = wing.members.filter((m) => m.type !== "tool");
  return (
    <div className="mx-auto w-full max-w-4xl overflow-y-auto px-5 py-8">
      {wing.intro ? (
        <p className="max-w-2xl whitespace-pre-line text-base leading-relaxed text-ink-soft">
          {wing.intro}
        </p>
      ) : null}
      <div className="mt-6 grid gap-3 md:grid-cols-2">
        {runnable.map((member) => (
          <Link
            key={`${member.type}:${member.slug}`}
            href={`/t/${tenantSlug}/${member.type === "team" ? "teams" : "workflows"}/${member.slug}`}
            className="rounded-2xl border border-line bg-raised/70 p-5 transition hover:-translate-y-0.5 hover:border-teal/50"
          >
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-teal">
              {member.type === "team" ? "Team" : "Workflow"}
            </p>
            <h2 className="mt-2 font-display text-xl font-semibold">{member.name}</h2>
            <p className="mt-1 text-sm text-slate-muted">
              {member.description || "Open chat"}
            </p>
          </Link>
        ))}
        {runnable.length === 0 ? (
          <p className="text-sm text-slate-muted md:col-span-2">
            Nothing to open in this wing yet.
          </p>
        ) : null}
      </div>
    </div>
  );
}

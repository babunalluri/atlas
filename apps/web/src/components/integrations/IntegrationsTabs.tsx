import { useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

export type IntegrationsTab = "apps" | "toolkits" | "channels";

const TABS: Array<{ key: IntegrationsTab; label: string }> = [
  { key: "apps", label: "Connected apps" },
  { key: "toolkits", label: "Toolkits" },
  { key: "channels", label: "Channels" },
];

function initialTab(): IntegrationsTab {
  if (typeof window === "undefined") return "apps";
  const wanted = new URLSearchParams(window.location.search).get("tab");
  return TABS.some((tab) => tab.key === wanted) ? (wanted as IntegrationsTab) : "apps";
}

/** The Integrations page: people's connected apps, Agno toolkits and messaging channels. */
export function IntegrationsTabs({ panels }: { panels: Record<IntegrationsTab, ReactNode> }) {
  const [tab, setTab] = useState<IntegrationsTab>(initialTab);

  function choose(next: IntegrationsTab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "apps") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }

  return (
    <div className="space-y-4">
      <header>
        <h1 className="font-display text-2xl font-semibold tracking-tight">Integrations</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
          Apps people connect to their own account, toolkits agents can use, and the messaging
          channels teams answer on.
        </p>
      </header>
      <div role="tablist" aria-label="Integrations" className="flex gap-1 border-b border-line">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => choose(item.key)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.key
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">{panels[tab]}</div>
    </div>
  );
}

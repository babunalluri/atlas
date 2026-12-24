import { useState } from "react";

import {
  LlmsTab,
  MembersTab,
  WingsTab,
} from "@/components/organizations/people-tabs";
import {
  EmbedTab,
  FeaturesTab,
  OidcTab,
  SamlTab,
  SignupTab,
  WalletTab,
} from "@/components/organizations/settings-tabs";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import type { Organization } from "@/lib/api/organizations";
import { cn } from "@/lib/utils";

const TABS = [
  { key: "members", label: "Members" },
  { key: "wings", label: "Wings & Teams" },
  { key: "llms", label: "LLMs" },
  { key: "saml", label: "SAML SSO" },
  { key: "oidc", label: "OIDC SSO" },
  { key: "embed", label: "Embed" },
  { key: "wallet", label: "Wallet" },
  { key: "features", label: "Features" },
  { key: "signup", label: "User Signup" },
] as const;

type Tab = (typeof TABS)[number]["key"];

function initialTab(): Tab {
  if (typeof window === "undefined") return "members";
  const wanted = new URLSearchParams(window.location.search).get("tab");
  return TABS.some((tab) => tab.key === wanted) ? (wanted as Tab) : "members";
}

/** One organization: its people, what it runs, sign-in, embedding, wallet and switches. */
export function OrganizationDetail({ org, orgs }: { org: Organization; orgs: Organization[] }) {
  const [tab, setTab] = useState<Tab>(initialTab);

  function choose(next: Tab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "members") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }

  return (
    <div className="space-y-4">
      <BackLink href="/admin/organizations" label="Organizations" />
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="font-display text-2xl font-semibold tracking-tight">{org.name}</h1>
        <span className="mono-cell text-sm text-slate-muted">/{org.slug}</span>
        <Badge tone={org.isActive ? "success" : "neutral"} dot>
          {org.isActive ? "Active" : "Inactive"}
        </Badge>
      </header>
      {!org.isActive ? (
        <p className="rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-sm">
          This organization is inactive: nobody in it can sign in, and its members, wings and
          wallet can&apos;t be changed until it is made active again.
        </p>
      ) : null}
      <div role="tablist" aria-label="Organization" className="flex flex-wrap gap-1 border-b border-line">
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
      <div role="tabpanel">
        {tab === "members" ? <MembersTab org={org} /> : null}
        {tab === "wings" ? <WingsTab org={org} orgs={orgs} /> : null}
        {tab === "llms" ? <LlmsTab org={org} orgs={orgs} /> : null}
        {tab === "saml" ? <SamlTab org={org} /> : null}
        {tab === "oidc" ? <OidcTab org={org} /> : null}
        {tab === "embed" ? <EmbedTab org={org} /> : null}
        {tab === "wallet" ? <WalletTab org={org} /> : null}
        {tab === "features" ? <FeaturesTab org={org} /> : null}
        {tab === "signup" ? <SignupTab org={org} /> : null}
      </div>
    </div>
  );
}

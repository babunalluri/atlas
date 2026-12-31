import { useSession } from "@/lib/auth/session";
import { useLocale, useTranslations } from "use-intl";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { AuthControls } from "@/components/auth/AuthControls";
import {
  sessionLooksSignedIn,
} from "@/lib/auth/auth-session";
import { BrandMark } from "@/components/layout/BrandMark";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import {
  clearPlatformTenantSelection,
  PLATFORM_TENANT_NAME_COOKIE,
  tokenIsPlatformAdmin,
} from "@/lib/auth/access-context";
import { getOnboardingStatus, getWorkspaceInfo } from "@/lib/api/admin";
import { forgetSetupStep, setupReturnStep, type SetupStepKey } from "@/lib/api/setup-guide";
import { useAgentOsToken } from "@/lib/auth/token";
import {
  ThemeToggle,
  useSurfaceTheme,
} from "@/components/layout/ThemeToggle";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import { filterAdminNavItems } from "@/lib/admin-nav";
import {
  BUILDER_HOME_HREF,
  builderMayOpen,
  isBuilderOnly,
  isSupportOnly,
  SUPPORT_DESK_HREF,
} from "@/lib/auth/desk-admin";
import { buttonClassName } from "@/components/ui/Button";
import { BUTTON_ICON_CLASS, WorkspaceIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { devAuth } from "@/lib/env";

type NavItem = {
  navKey: string;
  href: string;
  label: string;
  hint: string;
  icon: React.ReactNode;
};

function icon(children: React.ReactNode) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4 shrink-0"
      aria-hidden
    >
      {children}
    </svg>
  );
}

const icons = {
  agents: icon(
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M5 20c1.5-3.2 4-5 7-5s5.5 1.8 7 5" />
    </>,
  ),
  wings: icon(
    <>
      <path d="M12 6.5c-1.8-2-4.8-2.6-8.5-1.5.3 5.6 3.4 9 8.5 10.5" />
      <path d="M12 6.5c1.8-2 4.8-2.6 8.5-1.5-.3 5.6-3.4 9-8.5 10.5" />
      <path d="M12 6.5V20" />
    </>,
  ),
  teams: icon(
    <>
      <circle cx="9" cy="9" r="3.5" />
      <circle cx="16.5" cy="10.5" r="2.5" />
      <path d="M3.5 19c1.2-2.6 3.2-4 5.5-4s4.3 1.4 5.5 4" />
      <path d="M15.5 15.5c2 .2 3.6 1.4 4.8 3.5" />
    </>,
  ),
  workflows: icon(
    <>
      <rect x="3" y="4" width="6" height="5" rx="1" />
      <rect x="15" y="15" width="6" height="5" rx="1" />
      <path d="M9 6.5h5a2 2 0 0 1 2 2V15" />
    </>,
  ),
  tools: icon(
    <path d="M14.5 6.5a4 4 0 0 1 5-5l-3 3 .7 2.3 2.3.7 3-3a4 4 0 0 1-5 5L8 19a2.1 2.1 0 0 1-3-3l9.5-9.5Z" />,
  ),
  llms: icon(
    <>
      <rect x="5" y="5" width="14" height="14" rx="2" />
      <path d="M9 9h6v6H9z" />
      <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
    </>,
  ),
  activities: icon(
    <>
      <path d="M8 6h13M8 12h13M8 18h13" />
      <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
    </>,
  ),
  support: icon(
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="3.5" />
      <path d="m5.6 5.6 3.9 3.9M14.5 14.5l3.9 3.9M18.4 5.6l-3.9 3.9M9.5 14.5l-3.9 3.9" />
    </>,
  ),
  knowledge: icon(
    <>
      <path d="M4 19V5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2Z" />
      <path d="M4 19a2 2 0 0 0 2 2h13" />
      <path d="M9 7h6" />
    </>,
  ),
  approvals: icon(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </>,
  ),
  schedules: icon(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </>,
  ),
  traces: icon(
    <path d="M3 12h4l2.5-6 5 12L17 12h4" />,
  ),
  metrics: icon(
    <>
      <path d="M4 20V10" />
      <path d="M10 20V4" />
      <path d="M16 20v-8" />
      <path d="M22 20H2" />
    </>,
  ),
  evals: icon(
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="m9 12 2 2 4-4" />
      <path d="M9 7h6" />
    </>,
  ),
  memories: icon(
    <>
      <path d="M4 7a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V7Z" />
      <path d="M8 11h8" />
      <path d="M8 15h5" />
    </>,
  ),
  learnings: icon(
    <>
      <path d="M5 4h9l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />
      <path d="M14 4v5h5" />
      <path d="M8 13h8" />
      <path d="M8 17h6" />
    </>,
  ),
  impressions: icon(
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
      <path d="M15.5 4.5h5v4h-2l-1.5 1.5v-1.5h-1.5z" />
    </>,
  ),
  storages: icon(
    <>
      <ellipse cx="12" cy="5.5" rx="7" ry="2.5" />
      <path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13" />
      <path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5" />
    </>,
  ),
  training: icon(
    <>
      <path d="M3 9l9-5 9 5-9 5-9-5Z" />
      <path d="M7 11.2V16c1.4 1.3 3 2 5 2s3.6-.7 5-2v-4.8" />
      <path d="M21 9v5" />
    </>,
  ),
  credentials: icon(
    <>
      <circle cx="8" cy="14" r="4" />
      <path d="m11 11 8-8" />
      <path d="M16 6l2 2" />
      <path d="M19 3l2 2" />
    </>,
  ),
  secrets: icon(
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      <path d="M12 15v2" />
    </>,
  ),
  mail: icon(
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m4 7 8 6 8-6" />
    </>,
  ),
  setup: icon(
    <>
      <path d="M4 6h10M4 12h7M4 18h10" />
      <path d="m15 11 2 2 4-4" />
    </>,
  ),
  crown: icon(
    <>
      <path d="m3 8 4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8Z" />
    </>,
  ),
  integrations: icon(
    <>
      <path d="M8 3v5" />
      <path d="M16 3v5" />
      <path d="M5 8h14v3a7 7 0 0 1-7 7v3" />
    </>,
  ),
  access: icon(
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <circle cx="9" cy="11" r="2" />
      <path d="M6 17c.7-1.6 1.7-2.4 3-2.4s2.3.8 3 2.4" />
      <path d="M14 9h5" />
      <path d="M14 13h5" />
    </>,
  ),
  publicApi: icon(
    <>
      <path d="M4 7h16" />
      <path d="M4 12h10" />
      <path d="M4 17h7" />
      <path d="M16 14l4 3-4 3" />
    </>,
  ),
  mcp: icon(
    <>
      <rect x="3" y="4" width="18" height="7" rx="2" />
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M7 7.5h.01" />
      <path d="M7 16.5h.01" />
    </>,
  ),
  platform: icon(
    <>
      <path d="M12 3 4 7v5c0 5 3.4 8 8 9 4.6-1 8-4 8-9V7l-8-4Z" />
      <path d="M9 12h6" />
      <path d="M12 9v6" />
    </>,
  ),
  users: icon(
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3.5 19c1.2-2.8 3.3-4.2 5.5-4.2S13.3 16.2 14.5 19" />
      <circle cx="17" cy="9" r="2.5" />
      <path d="M15 15.8c1.7.3 3.1 1.3 4.2 3.2" />
    </>,
  ),
  notifications: icon(
    <>
      <path d="M6 9a6 6 0 0 1 12 0c0 7 3 7 3 7H3s3 0 3-7" />
      <path d="M10 19a2 2 0 0 0 4 0" />
    </>,
  ),
  alerts: icon(
    <>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>,
  ),
  billing: icon(
    <>
      <rect x="3" y="6" width="18" height="14" rx="2" />
      <path d="M3 10h18" />
      <path d="M7 15h2" />
    </>,
  ),
};

function useLocalizedNav(isPlatformAdmin: boolean, supportOnly: boolean, builderOnly = false) {
  const t = useTranslations("nav");
  return useMemo(() => {
    const item = (
      href: string,
      navKey: string,
      icon: React.ReactNode,
    ): NavItem => ({
      navKey,
      href,
      label: t(`items.${navKey}`),
      hint: t(`items.${navKey}Hint`),
      icon,
    });
    if (supportOnly) {
      // Support users get the desk and nothing else; the API enforces the same.
      return [
        {
          label: t("groups.support"),
          items: [item(SUPPORT_DESK_HREF, "supportTickets", icons.support)],
        },
      ];
    }
    if (builderOnly) {
      // Builders build the workspace; people, billing, monitoring stay with admins.
      return [
        {
          label: t("groups.build"),
          items: [
            item("/admin/onboarding", "setupGuide", icons.setup),
            item("/admin/wings", "wings", icons.wings),
            item("/admin/teams", "teams", icons.teams),
            item("/admin/workflows", "workflows", icons.workflows),
            item("/admin/agents", "agents", icons.agents),
            item("/admin/tools", "tools", icons.tools),
            item("/admin/llms", "llms", icons.llms),
          ],
        },
        {
          label: t("groups.configure"),
          items: [
            item("/admin/knowledge", "knowledge", icons.knowledge),
            item("/admin/storages", "storages", icons.storages),
            item("/admin/credentials", "credentials", icons.credentials),
            item("/admin/secrets-variables", "secretsVariables", icons.secrets),
          ],
        },
      ];
    }
    const groups = [
      {
        label: t("groups.build"),
        items: [
          item("/admin/onboarding", "setupGuide", icons.setup),
          item("/admin/wings", "wings", icons.wings),
          item("/admin/teams", "teams", icons.teams),
          item("/admin/workflows", "workflows", icons.workflows),
          item("/admin/agents", "agents", icons.agents),
          item("/admin/tools", "tools", icons.tools),
          item("/admin/llms", "llms", icons.llms),
          item("/admin/integrations", "integrations", icons.integrations),
        ],
      },
      {
        label: t("groups.monitor"),
        items: [
          item("/admin/activities", "activities", icons.activities),
          item(SUPPORT_DESK_HREF, "supportTickets", icons.support),
          item("/admin/approvals", "approvals", icons.approvals),
          item("/admin/schedules", "schedules", icons.schedules),
          item("/admin/metrics", "metrics", icons.metrics),
          item("/admin/evals", "evaluations", icons.evals),
        ],
      },
      {
        label: t("groups.configure"),
        items: [
          item("/admin/knowledge", "knowledge", icons.knowledge),
          item("/admin/impressions", "impressions", icons.impressions),
          item("/admin/storages", "storages", icons.storages),
          item("/admin/memory", "memory", icons.memories),
          item("/admin/learnings", "learnings", icons.learnings),
          item("/admin/training", "training", icons.training),
          item("/admin/users", "users", icons.users),
          item("/admin/notifications", "notifications", icons.notifications),
          item("/admin/alerts", "alerts", icons.alerts),
          item("/admin/billing", "billing", icons.billing),
          item("/admin/credentials", "credentials", icons.credentials),
          item("/admin/secrets-variables", "secretsVariables", icons.secrets),
          item("/admin/public-api", "publicApi", icons.publicApi),
          item("/admin/api-keys", "apiKeys", icons.access),
          item("/admin/mcp", "mcpServer", icons.mcp),
        ],
      },
    ]
      .map((group) => ({
        ...group,
        items: filterAdminNavItems(group.items, isPlatformAdmin),
      }))
      .filter((group) => group.items.length > 0);
    if (!isPlatformAdmin) return groups;
    return [
      {
        label: t("groups.platform"),
        items: [
          item("/admin/organizations", "organizations", icons.platform),
          item("/admin/platform-secrets", "platformSecrets", icons.secrets),
          item("/admin/agent-mail", "agentMail", icons.mail),
          item("/admin/support-mode", "supportMode", icons.crown),
          item(
            "/admin/platform/sandbox-packages",
            "sandboxPackages",
            icons.platform,
          ),
        ],
      },
      ...groups,
    ];
  }, [builderOnly, isPlatformAdmin, supportOnly, t]);
}

function NavLinks({
  pathname,
  isPlatformAdmin,
  supportOnly,
  builderOnly = false,
  onNavigate,
}: {
  pathname: string;
  isPlatformAdmin: boolean;
  supportOnly: boolean;
  builderOnly?: boolean;
  onNavigate?: () => void;
}) {
  const groups = useLocalizedNav(isPlatformAdmin, supportOnly, builderOnly);
  // Ignore repeat clicks while a navigation is still in flight (slow RSC).
  const pendingHref = useRef<string | null>(null);

  useEffect(() => {
    pendingHref.current = null;
  }, [pathname]);

  return (
    <nav className="flex flex-col gap-6">
      {groups.map((group) => (
        <div key={group.label}>
          <p className="px-3 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-muted">
            {group.label}
          </p>
          <div className="flex flex-col gap-0.5">
            {group.items.map((item) => {
              const active = pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  // Default prefetch floods ~15 RSC payloads on every shell paint.
                  prefetch={false}
                  onClick={(event) => {
                    if (
                      pendingHref.current !== null &&
                      pendingHref.current !== item.href
                    ) {
                      event.preventDefault();
                      return;
                    }
                    if (pendingHref.current === item.href) {
                      event.preventDefault();
                      return;
                    }
                    pendingHref.current = item.href;
                    onNavigate?.();
                  }}
                  title={item.hint}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md border-l-2 px-3 py-1.5 text-sm font-medium transition",
                    active
                      ? "border-teal bg-ink text-canvas"
                      : "border-transparent text-slate-muted hover:bg-fog/70 hover:text-ink",
                  )}
                >
                  <span className={active ? "text-teal-bright" : "text-slate-muted"}>
                    {item.icon}
                  </span>
                  {item.label}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}

export function AdminShell({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const locale = useLocale();
  const tNav = useTranslations("nav");
  const tCommon = useTranslations("common");
  const { getAccessToken, isLoaded, isSignedIn } = useAgentOsToken();
  const { data: session, status } = useSession();
  const orgId = (session as { orgId?: string } | null)?.orgId;
  const allowDevBypass = devAuth();
  const { theme, changeTheme } = useSurfaceTheme("admin");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [supportOnly, setSupportOnly] = useState(false);
  const [builderOnly, setBuilderOnly] = useState(false);
  const [selectedTenantName, setSelectedTenantName] = useState<string | null>(
    null,
  );
  const [workspaceHref, setWorkspaceHref] = useState<string | null>(null);
  const onOnboardingRoute = pathname.startsWith("/admin/onboarding");
  // Left the setup guide to create something: offer the way back.
  const [setupReturn, setSetupReturn] = useState<SetupStepKey | null>(null);
  useEffect(() => {
    setSetupReturn(onOnboardingRoute ? null : setupReturnStep());
  }, [onOnboardingRoute, pathname]);
  const mobileNavId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const lastOrgIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (allowDevBypass) return;
    if (status === "loading") return;
    if (status === "authenticated" || sessionLooksSignedIn(session)) {
      return;
    }
    if (status !== "unauthenticated") return;
    const callbackUrl = `/${locale}${pathname === "/" ? "/admin" : pathname}`;
    router.replace(
      `/?signin=1&callbackUrl=${encodeURIComponent(callbackUrl)}`,
    );
  }, [
    allowDevBypass,
    session,
    locale,
    pathname,
    router,
    status,
  ]);

  useEffect(() => {
    const nameCookie = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${PLATFORM_TENANT_NAME_COOKIE}=`));
    if (nameCookie) {
      setSelectedTenantName(
        decodeURIComponent(nameCookie.split("=").slice(1).join("=")),
      );
    }
  }, []);

  // Switching active org must drop Platform → Open workspace override so
  // requests use the home tenant for the active org (avoids stale 403s).
  useEffect(() => {
    if (lastOrgIdRef.current === undefined) {
      lastOrgIdRef.current = orgId;
      return;
    }
    if (lastOrgIdRef.current !== orgId) {
      lastOrgIdRef.current = orgId;
      clearPlatformTenantSelection();
      setSelectedTenantName(null);
    }
  }, [orgId]);

  // Re-check after auth is ready. Depend only on auth readiness — not on
  // getAccessToken identity — to avoid effect thrash / click lag.
  useEffect(() => {
    if (!isLoaded) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!isSignedIn) {
          if (!cancelled) setIsPlatformAdmin(false);
          return;
        }
        const token = await getAccessToken();
        if (!cancelled) {
          setIsPlatformAdmin(token ? tokenIsPlatformAdmin(token) : false);
        }
      } catch {
        if (!cancelled) setIsPlatformAdmin(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getAccessToken is stable via ref
  }, [isLoaded, isSignedIn]);

  useEffect(() => {
    if (onOnboardingRoute || !isLoaded || !isSignedIn) return;
    let cancelled = false;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || cancelled) return;
        const status = await getOnboardingStatus(token);
        if (cancelled) return;
        if (!status.provisioned) {
          router.replace("/admin/onboarding");
          return;
        }
        // End users do not build the control plane — only run assigned workflows.
        const workspace = await getWorkspaceInfo(token);
        if (cancelled) return;
        const slug = workspace.slug || status.tenant_slug;
        if (slug) {
          setWorkspaceHref(`/t/${slug}/chat`);
        }
        if (workspace.can_administer === false) {
          if (isBuilderOnly(workspace)) {
            setBuilderOnly(true);
          } else if (isSupportOnly(workspace)) {
            setSupportOnly(true);
          } else {
            router.replace(`/t/${workspace.slug}/chat`);
          }
        }
      } catch {
        // Ignore — individual pages still surface API errors.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per auth readiness
  }, [isLoaded, isSignedIn, onOnboardingRoute, router]);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  const offDesk =
    (supportOnly && !pathname.startsWith(SUPPORT_DESK_HREF)) ||
    (builderOnly && !builderMayOpen(pathname));
  useEffect(() => {
    if (offDesk) router.replace(builderOnly ? BUILDER_HOME_HREF : SUPPORT_DESK_HREF);
  }, [builderOnly, offDesk, router]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );

    const items = focusables();
    (items[0] ?? drawer).focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileNavOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = focusables();
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      (previouslyFocused ?? menuButtonRef.current)?.focus?.();
    };
  }, [mobileNavOpen]);

  function leaveTenantWorkspace() {
    clearPlatformTenantSelection();
    setSelectedTenantName(null);
    router.replace("/admin/organizations");
  }

  return (
    <div
      data-theme={theme === "dark" ? "dark" : undefined}
      className="app-canvas flex h-dvh flex-col overflow-hidden text-ink"
    >
      <header className="glass-bar z-30 shrink-0 border-b border-line/70">
        <div className="flex items-center justify-between gap-6 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <button
              hidden={onOnboardingRoute}
              ref={menuButtonRef}
              type="button"
              aria-label="Toggle navigation"
              aria-expanded={mobileNavOpen}
              aria-controls={mobileNavId}
              onClick={() => setMobileNavOpen((open) => !open)}
              className="shrink-0 rounded-md border border-line bg-raised px-2.5 py-1.5 text-xs font-medium text-slate-muted hover:text-ink lg:hidden"
            >
              Menu
            </button>
            <BrandMark subtitle={tNav("brandSubtitle")} />
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {setupReturn ? (
              <span className="flex items-center rounded-md border border-teal/30 bg-teal/10 text-xs font-medium text-teal">
                <Link
                  href={`/admin/onboarding?step=${setupReturn}`}
                  className="px-2.5 py-1.5 hover:bg-teal/15"
                >
                  ← Back to setup
                </Link>
                <button
                  type="button"
                  aria-label="Hide the link back to setup"
                  onClick={() => {
                    forgetSetupStep();
                    setSetupReturn(null);
                  }}
                  className="border-l border-teal/30 px-2 py-1.5 hover:bg-teal/15"
                >
                  ×
                </button>
              </span>
            ) : null}
            {workspaceHref && !onOnboardingRoute ? (
              <Link
                href={workspaceHref}
                className={buttonClassName({ variant: "secondary", size: "sm" })}
              >
                <WorkspaceIcon className={BUTTON_ICON_CLASS} />
                Workspace
              </Link>
            ) : null}
            {isPlatformAdmin && selectedTenantName ? (
              <button
                type="button"
                onClick={leaveTenantWorkspace}
                title="Return to platform administration"
                className="hidden max-w-[14rem] truncate rounded-md border border-teal/30 bg-teal/10 px-2.5 py-1.5 text-xs font-medium text-teal hover:bg-teal/15 sm:block"
              >
                Tenant: {selectedTenantName} · {tCommon("exitTenant")}
              </button>
            ) : null}
            <ThemeToggle theme={theme} onChange={changeTheme} />
            <NotificationBell surface="admin" />
            <AuthControls />
          </div>
        </div>
      </header>
      <div className="relative mx-auto flex min-h-0 w-full max-w-[1600px] flex-1">
        {mobileNavOpen ? (
          <div className="absolute inset-0 z-20 lg:hidden">
            <div
              className="absolute inset-0 bg-ink/30"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside
              ref={drawerRef}
              id={mobileNavId}
              role="dialog"
              aria-modal="true"
              aria-label="Navigation"
              tabIndex={-1}
              className="overlay-y-auto glass-bar absolute inset-y-0 left-0 w-64 border-r border-line/70 px-3 py-6 outline-none"
            >
              <NavLinks
                pathname={pathname}
                isPlatformAdmin={isPlatformAdmin}
                supportOnly={supportOnly}
                builderOnly={builderOnly}
                onNavigate={() => setMobileNavOpen(false)}
              />
            </aside>
          </div>
        ) : null}
        {onOnboardingRoute ? null : (
          <aside className="overlay-y-auto hidden min-h-0 w-60 shrink-0 border-r border-line/70 px-3 py-6 lg:block">
            <NavLinks
              pathname={pathname}
              isPlatformAdmin={isPlatformAdmin}
              supportOnly={supportOnly}
              builderOnly={builderOnly}
            />
          </aside>
        )}
        <main className="overlay-y-auto flex min-h-0 min-w-0 flex-1 flex-col px-5 py-8">
          {offDesk ? null : children}
        </main>
      </div>
    </div>
  );
}

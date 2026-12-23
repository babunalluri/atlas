/**
 * Locale-aware navigation. Paths given here omit the locale ("/admin/teams");
 * the current locale is prefixed automatically, as next-intl did before.
 */
import {
  createElement,
  forwardRef,
  useMemo,
  type AnchorHTMLAttributes,
  type MouseEvent,
} from "react";
import { useLocale } from "use-intl";

import { isLocale, type AppLocale } from "@/i18n/routing";
import {
  navigate,
  refreshData,
  useRawPathname,
  type NavigateOptions,
} from "@/lib/router/location";
import { RedirectSignal } from "@/lib/router/signals";

function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");
}

/** "/admin" + "fr" → "/fr/admin". Leaves external, hash and localized paths alone. */
export function localizeHref(href: string, locale: string): string {
  if (!href.startsWith("/") || isExternal(href)) return href;
  const first = href.split(/[/?#]/)[1];
  if (isLocale(first)) return href;
  return href === "/" ? `/${locale}` : `/${locale}${href}`;
}

export function getPathname({ href, locale }: { href: string; locale: string }): string {
  return localizeHref(href, locale);
}

/** Path below the locale, e.g. "/admin/teams" for "/en/admin/teams". */
export function stripLocale(pathname: string): string {
  const parts = pathname.split("/");
  if (isLocale(parts[1])) return `/${parts.slice(2).join("/")}`.replace(/\/$/, "") || "/";
  return pathname;
}

export function usePathname(): string {
  return stripLocale(useRawPathname());
}

type RouterOptions = NavigateOptions & { locale?: AppLocale };

export function useRouter() {
  const current = useLocale();
  return useMemo(
    () => ({
      push(href: string, options: RouterOptions = {}) {
        navigate(localizeHref(href, options.locale ?? current), options);
      },
      replace(href: string, options: RouterOptions = {}) {
        navigate(localizeHref(href, options.locale ?? current), { ...options, replace: true });
      },
      back() {
        window.history.back();
      },
      forward() {
        window.history.forward();
      },
      /** Reload data on the current screen. */
      refresh() {
        refreshData();
      },
      prefetch() {
        // Routes load on demand; nothing to prefetch.
      },
    }),
    [current],
  );
}

/**
 * Stop rendering and go elsewhere. Works while rendering and inside data
 * loaders; the route boundary performs the navigation.
 */
export function redirect(target: string | { href: string; locale: string }): never {
  const href =
    typeof target === "string" ? target : localizeHref(target.href, target.locale);
  throw new RedirectSignal(href);
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  href: string;
  locale?: AppLocale;
  replace?: boolean;
  scroll?: boolean;
  prefetch?: boolean;
};

export const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link(
  { href, locale, replace, scroll, prefetch: _prefetch, onClick, target, ...rest },
  ref,
) {
  const current = useLocale();
  const resolved = localizeHref(href, locale ?? current);
  return createElement("a", {
    ...rest,
    ref,
    href: resolved,
    target,
    onClick(event: MouseEvent<HTMLAnchorElement>) {
      onClick?.(event);
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        (target && target !== "_self") ||
        isExternal(resolved) ||
        rest.download !== undefined
      ) {
        return;
      }
      event.preventDefault();
      navigate(resolved, { replace, scroll });
    },
  });
});

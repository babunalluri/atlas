import { preferredLocale, isLocale } from "@/i18n/routing";
import { RouterView } from "@/lib/router";

/** Old admin sections that moved; bookmarks still work. */
const MOVED_ADMIN_SECTIONS: Record<string, string> = {
  traces: "activities",
  sessions: "activities",
};

/**
 * Every page lives under a locale ("/en/admin/teams"). Paths without one get
 * the visitor's preferred locale; moved admin sections forward to their new home.
 */
export function resolvePath(pathname: string, search: string): string | null {
  const query = search ? `?${search}` : "";
  const parts = pathname.split("/").filter(Boolean);
  if (!isLocale(parts[0])) {
    const rest = parts.length ? `/${parts.join("/")}` : "";
    return `/${preferredLocale()}${rest}${query}`;
  }
  // Service accounts are listed and made on the Users page; each keeps its own page.
  if (parts[1] === "admin" && parts[2] === "service-accounts" && parts.length === 3) {
    return `/${parts[0]}/admin/users?type=service`;
  }
  if (parts[1] === "admin" && parts[2] === "service-accounts" && parts[3] === "new") {
    return `/${parts[0]}/admin/users/new?type=service`;
  }
  if (parts[1] === "admin" && parts[2] && MOVED_ADMIN_SECTIONS[parts[2]]) {
    // Old links carried a session id, not an activity id: open the list.
    const target = [parts[0], "admin", MOVED_ADMIN_SECTIONS[parts[2]]];
    return `/${target.join("/")}${query}`;
  }
  return null;
}

export function App() {
  return <RouterView resolve={resolvePath} />;
}

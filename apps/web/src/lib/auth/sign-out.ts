import { locales } from "@/i18n/routing";

/**
 * Public signed-out home. Never return a workspace/desk/admin path — those
 * shells treat a leftover session cookie as "still logged in".
 */
export function atlasSignedOutHomePath(callbackUrl = "/"): string {
  const fallback = "/";
  const raw = (callbackUrl ?? "").trim() || fallback;
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      pathname = new URL(raw).pathname || fallback;
    } catch {
      return fallback;
    }
  } else if (!raw.startsWith("/") || raw.startsWith("//")) {
    return fallback;
  }
  const segment = pathname.split("/").filter(Boolean)[0];
  if (segment && (locales as readonly string[]).includes(segment)) {
    return `/${segment}`;
  }
  return fallback;
}

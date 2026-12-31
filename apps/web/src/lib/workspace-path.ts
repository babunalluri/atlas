/** The same path in another workspace: /en/t/acme/chat → /en/t/globex/chat. */
export function inWorkspace(pathname: string, fromSlug: string, toSlug: string): string {
  const marker = `/t/${fromSlug}`;
  const at = pathname.indexOf(`${marker}/`) >= 0 ? pathname.indexOf(`${marker}/`) : pathname.endsWith(marker) ? pathname.length - marker.length : -1;
  if (at < 0) return pathname;
  return `${pathname.slice(0, at)}/t/${toSlug}${pathname.slice(at + marker.length)}`;
}

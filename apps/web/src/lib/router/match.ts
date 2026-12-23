/**
 * Folder-based routes, resolved in the browser.
 *
 *   routes/[locale]/(admin)/admin/teams/[teamId]/page.tsx
 *     → /:locale/admin/teams/:teamId, wrapped by every layout.tsx above it
 *
 * `[x]` is a parameter, `[...x]` a catch-all, `[[...x]]` an optional
 * catch-all, and `(group)` folders organize files without adding to the URL.
 */

export type Segment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "catchAll"; name: string; optional: boolean };

export type RouteDef = {
  /** Folder path below routes/, e.g. "[locale]/(admin)/admin/teams/[teamId]". */
  dir: string;
  segments: Segment[];
  /** Layout folder paths, outermost first ("" is the routes/ root). */
  layouts: string[];
  /** Nearest folder with a loading.tsx, if any. */
  loading: string | null;
};

export type RouteMatch = {
  route: RouteDef;
  params: Record<string, string>;
};

function parseSegment(part: string): Segment | null {
  if (/^\(.+\)$/.test(part)) return null;
  let found = /^\[\[\.\.\.(.+)\]\]$/.exec(part);
  if (found) return { kind: "catchAll", name: found[1], optional: true };
  found = /^\[\.\.\.(.+)\]$/.exec(part);
  if (found) return { kind: "catchAll", name: found[1], optional: false };
  found = /^\[(.+)\]$/.exec(part);
  if (found) return { kind: "param", name: found[1] };
  return { kind: "static", value: part };
}

function weight(segment: Segment): number {
  if (segment.kind === "static") return 3;
  if (segment.kind === "param") return 2;
  return segment.optional ? 0 : 1;
}

/** Most specific first: static beats parameter beats catch-all, per segment. */
function compareRoutes(a: RouteDef, b: RouteDef): number {
  const length = Math.max(a.segments.length, b.segments.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.segments[index];
    const right = b.segments[index];
    if (!left) return 1;
    if (!right) return -1;
    const diff = weight(right) - weight(left);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Build routes from folder paths (relative to routes/, without the file name).
 */
export function buildRoutes(
  pageDirs: string[],
  layoutDirs: string[],
  loadingDirs: string[] = [],
): RouteDef[] {
  const layoutSet = new Set(layoutDirs);
  const loadingSet = new Set(loadingDirs);
  const routes = pageDirs.map((dir) => {
    const parts = dir ? dir.split("/") : [];
    const segments = parts
      .map(parseSegment)
      .filter((segment): segment is Segment => segment !== null);
    const prefixes = [""];
    for (let index = 1; index <= parts.length; index += 1) {
      prefixes.push(parts.slice(0, index).join("/"));
    }
    const loading = [...prefixes].reverse().find((prefix) => loadingSet.has(prefix));
    return {
      dir,
      segments,
      layouts: prefixes.filter((prefix) => layoutSet.has(prefix)),
      loading: loading ?? null,
    };
  });
  return routes.sort(compareRoutes);
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function matchPath(routes: RouteDef[], pathname: string): RouteMatch | null {
  const parts = pathname.split("/").filter(Boolean).map(decode);
  for (const route of routes) {
    const params: Record<string, string> = {};
    let index = 0;
    let matched = true;
    for (const segment of route.segments) {
      if (segment.kind === "catchAll") {
        const rest = parts.slice(index);
        if (!rest.length && !segment.optional) matched = false;
        params[segment.name] = rest.join("/");
        index = parts.length;
        break;
      }
      const part = parts[index];
      if (part === undefined) {
        matched = false;
        break;
      }
      if (segment.kind === "static" && segment.value !== part) {
        matched = false;
        break;
      }
      if (segment.kind === "param") params[segment.name] = part;
      index += 1;
    }
    if (matched && index === parts.length) return { route, params };
  }
  return null;
}

/**
 * Every page of the web app, read from the folder router (src/routes/**\/page.tsx).
 * The coverage guard and the page × role spec both use this list, so a new
 * page is noticed without anyone adding it by hand.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

export type PageRoute = {
  /** e.g. /:locale/admin/agents/:agentId */
  pattern: string;
  /** The page file, relative to src/routes. */
  file: string;
  /** Parameter names other than locale. */
  params: string[];
  regex: RegExp;
};

const ROUTES_DIR = path.resolve(__dirname, "../../src/routes");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name === "page.tsx") out.push(full);
  }
  return out;
}

function segmentPattern(segment: string): { text: string; regex: string; param?: string } | null {
  if (/^\(.*\)$/.test(segment)) return null; // route group: no URL segment
  const optionalCatchAll = /^\[\[\.\.\.(.+)\]\]$/.exec(segment);
  if (optionalCatchAll) return { text: `*${optionalCatchAll[1]}`, regex: "(?:/.*)?", param: optionalCatchAll[1] };
  const catchAll = /^\[\.\.\.(.+)\]$/.exec(segment);
  if (catchAll) return { text: `*${catchAll[1]}`, regex: "/.+", param: catchAll[1] };
  const param = /^\[(.+)\]$/.exec(segment);
  if (param) return { text: `:${param[1]}`, regex: "/[^/]+", param: param[1] };
  return { text: segment, regex: `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` };
}

export function pageRoutes(): PageRoute[] {
  return walk(ROUTES_DIR)
    .map((file) => {
      const rel = path.relative(ROUTES_DIR, path.dirname(file));
      const segments = rel ? rel.split(path.sep) : [];
      const parts = segments.map(segmentPattern).filter((p): p is NonNullable<typeof p> => p !== null);
      let regex = "";
      let pattern = "";
      const params: string[] = [];
      for (const part of parts) {
        if (part.text.startsWith("*")) {
          regex += part.regex;
          pattern += `/${part.text}`;
        } else {
          regex += part.regex;
          pattern += `/${part.text}`;
        }
        if (part.param && part.param !== "locale") params.push(part.param);
      }
      return {
        pattern: pattern || "/",
        file: path.relative(ROUTES_DIR, file),
        params,
        regex: new RegExp(`^${regex || "/"}/?$`),
      };
    })
    .sort((a, b) => a.pattern.localeCompare(b.pattern));
}

/** The page a URL path lands on, or null. Static segments win over parameters. */
export function routeForPath(pathname: string, routes = pageRoutes()): PageRoute | null {
  const matches = routes.filter((r) => r.regex.test(pathname));
  if (matches.length === 0) return null;
  const score = (r: PageRoute) => r.pattern.split("/").filter((s) => s && !s.startsWith(":") && !s.startsWith("*")).length;
  return matches.sort((a, b) => score(b) - score(a))[0];
}

/** A concrete URL for a page: the locale, and each parameter from `values`. */
export function fillPattern(route: PageRoute, values: Record<string, string>, locale = "en"): string {
  return route.pattern
    .split("/")
    .map((seg) => {
      if (seg === ":locale") return locale;
      if (seg.startsWith(":")) {
        const value = values[seg.slice(1)];
        if (value === undefined) throw new Error(`No value for ${seg} in ${route.pattern}`);
        return encodeURIComponent(value);
      }
      if (seg.startsWith("*")) return values[seg.slice(1)] ?? "";
      return seg;
    })
    .join("/")
    .replace(/\/+$/, "") || "/";
}

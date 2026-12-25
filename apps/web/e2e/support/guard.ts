/**
 * The coverage guard, run as a Playwright reporter at the end of a full run
 * (E2E_GUARD=1, set by `npm run test:e2e`). It fails the run when:
 *
 * - a catalogue case of a finished module has no passing test;
 * - a test names a case id the catalogue doesn't have;
 * - a page or API route is neither covered nor listed as pending;
 * - a pending page or route is covered now, or no longer exists (take it off the list);
 * - with E2E_STRICT=1: anything at all is still pending.
 *
 * A page counts as covered when a passing test reached it with real ids. An API
 * route counts when it answered a 2xx/3xx during the run (recorded by the API).
 * Pending lists live in e2e/coverage/; they may only shrink. When a list is
 * missing and E2E_WRITE_PENDING=1, the guard writes the first one.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

import { CATALOGUE } from "../catalogue";
import { caseIdsIn } from "../catalogue/types";
import { pageRoutes, routeForPath } from "./pages";

const E2E_DIR = path.resolve(__dirname, "..");
const RUN_DIR = path.join(E2E_DIR, ".run");
const PENDING_PAGES = path.join(E2E_DIR, "coverage/pending-pages.json");
const PENDING_API = path.join(E2E_DIR, "coverage/pending-api.json");

function readJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
}

function readLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

type Check = { label: string; problems: string[]; pending: string[] };

function compare(label: string, all: string[], covered: Set<string>, pendingFile: string): Check {
  const problems: string[] = [];
  const existing = new Set(all);
  const uncovered = all.filter((item) => !covered.has(item));
  if (!existsSync(pendingFile) && process.env.E2E_WRITE_PENDING === "1") {
    writeFileSync(pendingFile, `${JSON.stringify(uncovered.sort(), null, 2)}\n`);
  }
  const pending = readJson<string[]>(pendingFile, []);
  const pendingSet = new Set(pending);
  for (const item of uncovered) {
    if (!pendingSet.has(item)) problems.push(`not covered: ${item}`);
  }
  for (const item of pending) {
    if (!existing.has(item)) problems.push(`pending but no longer exists (remove it): ${item}`);
    else if (covered.has(item)) problems.push(`pending but covered now (remove it): ${item}`);
  }
  return { label, problems, pending };
}

export default class CoverageGuard implements Reporter {
  private results = new Map<string, { test: TestCase; passed: boolean }>();

  onTestEnd(test: TestCase, result: TestResult): void {
    const passed = result.status === "passed";
    const previous = this.results.get(test.id);
    // A retry that passes counts.
    this.results.set(test.id, { test, passed: passed || Boolean(previous?.passed) });
  }

  async onEnd(result: FullResult): Promise<{ status?: FullResult["status"] } | undefined> {
    if (process.env.E2E_GUARD !== "1") return undefined;
    const checks: Check[] = [];

    // 1. Use cases.
    const known = new Map<string, string>();
    for (const module of CATALOGUE) for (const c of module.cases) known.set(c.id, module.key);
    const passedCases = new Set<string>();
    const caseProblems: string[] = [];
    for (const { test, passed } of this.results.values()) {
      for (const id of caseIdsIn(test.titlePath().join(" "))) {
        if (!known.has(id)) caseProblems.push(`unknown use case ${id} in "${test.title}"`);
        if (passed) passedCases.add(id);
      }
    }
    const pendingModules: string[] = [];
    for (const module of CATALOGUE) {
      if (!module.done) {
        pendingModules.push(`${module.key} (${module.cases.length} cases)`);
        continue;
      }
      for (const c of module.cases) {
        if (!passedCases.has(c.id)) caseProblems.push(`no passing test for ${c.id} (${module.key}): ${c.title}`);
      }
    }
    checks.push({ label: "use cases", problems: caseProblems, pending: pendingModules });

    // 2. Pages.
    const routes = pageRoutes();
    const placeholder = new Set(
      [...this.results.values()]
        .filter(({ test }) => test.annotations.some((a) => a.type === "placeholder-ids"))
        .map(({ test }) => test.id),
    );
    const coveredPages = new Set<string>();
    const visitsDir = path.join(RUN_DIR, "pages");
    const visitFiles = existsSync(visitsDir) ? readdirSync(visitsDir) : [];
    for (const file of visitFiles) {
      for (const visit of readLines<{ testId: string; url: string }>(path.join(visitsDir, file))) {
        if (!this.results.get(visit.testId)?.passed || placeholder.has(visit.testId)) continue;
        let pathname: string;
        try {
          pathname = new URL(visit.url).pathname;
        } catch {
          continue;
        }
        const route = routeForPath(pathname, routes);
        if (route) coveredPages.add(route.pattern);
      }
    }
    checks.push(compare("pages", routes.map((r) => r.pattern), coveredPages, PENDING_PAGES));

    // 3. API routes.
    const apiRoutes = readJson<{ method: string; path: string }[]>(path.join(RUN_DIR, "api-routes.json"), []);
    const coveredApi = new Set(
      readLines<{ method: string; path: string }>(path.join(RUN_DIR, "api-coverage.jsonl")).map((h) => `${h.method} ${h.path}`),
    );
    checks.push(compare("API routes", apiRoutes.map((r) => `${r.method} ${r.path}`), coveredApi, PENDING_API));

    const strict = process.env.E2E_STRICT === "1";
    let failed = false;
    console.log("\nCoverage guard");
    for (const check of checks) {
      const pendingNote = check.pending.length ? `, ${check.pending.length} pending` : "";
      console.log(`  ${check.label}: ${check.problems.length ? `${check.problems.length} problem(s)` : "ok"}${pendingNote}`);
      for (const problem of check.problems) console.log(`    - ${problem}`);
      if (check.problems.length) failed = true;
      if (strict && check.pending.length) {
        failed = true;
        console.log(`    - E2E_STRICT: still pending: ${check.pending.slice(0, 20).join(", ")}${check.pending.length > 20 ? ", …" : ""}`);
      }
    }
    console.log(`  pages: ${coveredPages.size}/${routes.length} covered; API routes: ${coveredApi.size}/${apiRoutes.length} covered`);
    if (failed && result.status === "passed") return { status: "failed" };
    return undefined;
  }

  printsToStdio(): boolean {
    return false;
  }
}

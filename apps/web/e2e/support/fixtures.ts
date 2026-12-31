/**
 * The suite's test object. Every page opened through it:
 * - fails the test on an uncaught script error;
 * - records the URLs it reached, for the page coverage guard.
 *
 * Use `pageAs("member")` for a signed-in browser, `apiAs("tenantAdmin")` for API
 * calls as someone, and `standins` for the outbox and the scripted model.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";

import { Api, apiAs as signedApi, signInToken, Standins, type Who } from "./api";
import { API_URL, LOCALE } from "./env";

export const RUN_DIR = path.resolve(__dirname, "../.run");
export const PAGE_VISITS_DIR = path.join(RUN_DIR, "pages");

/** Mark a test whose URLs use made-up ids: they don't count as covering a page. */
export const PLACEHOLDER_IDS = { type: "placeholder-ids" } as const;

type Fixtures = {
  pageAs: (who: Who) => Promise<Page>;
  apiAs: (who: Who) => Promise<Api>;
  anonApi: Api;
  standins: Standins;
};

function watch(page: Page, errors: string[]): void {
  page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.message}`));
}

/** Hosts the app asks for that tests simply do without (web fonts fall back). */
const QUIETLY_BLOCKED = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

function isLocal(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.protocol === "data:" || url.protocol === "blob:";
}

/**
 * The browser stays on this machine too. Chrome itself can't resolve any outside
 * name (see the launch flags in playwright.config.ts); on top of that, any request
 * elsewhere is aborted, and one to an unexpected host fails the test, including
 * one reached through a redirect, which routes don't see. A test that stands in
 * for an outside service answers the local request that would lead there.
 */
async function sealOff(context: BrowserContext, outside: string[]): Promise<void> {
  context.on("requestfailed", (request) => {
    const url = new URL(request.url());
    if (isLocal(url) || QUIETLY_BLOCKED.has(url.hostname)) return;
    if (request.failure()?.errorText.includes("NAME_NOT_RESOLVED")) {
      outside.push(`${request.method()} ${url.origin}${url.pathname}`);
    }
  });
  await context.route(
    (url) => !isLocal(url),
    async (route) => {
      const url = new URL(route.request().url());
      if (!QUIETLY_BLOCKED.has(url.hostname)) outside.push(`${route.request().method()} ${url.origin}${url.pathname}`);
      await route.abort("blockedbyclient");
    },
  );
}

/** Count the page now showing as covered by this test (see the guard). */
export function recordPageCovered(url: string): void {
  const info = test.info();
  mkdirSync(PAGE_VISITS_DIR, { recursive: true });
  appendFileSync(
    path.join(PAGE_VISITS_DIR, `worker-${info.workerIndex}.jsonl`),
    `${JSON.stringify({ testId: info.testId, url })}\n`,
  );
}

export const test = base.extend<Fixtures>({
  page: async ({ page }, use) => {
    const errors: string[] = [];
    const outside: string[] = [];
    await sealOff(page.context(), outside);
    watch(page, errors);
    await use(page);
    expect(errors, "uncaught errors in the page").toEqual([]);
    expect(outside, "requests that tried to leave this machine").toEqual([]);
  },

  pageAs: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];
    const outside: string[] = [];
    await use(async (who) => {
      const context = await browser.newContext();
      contexts.push(context);
      await sealOff(context, outside);
      // Signing in through the context's own request sets the refresh cookie in it.
      await signInToken(context.request, who);
      const page = await context.newPage();
      watch(page, errors);
      return page;
    });
    for (const context of contexts) await context.close();
    expect(errors, "uncaught errors in the page").toEqual([]);
    expect(outside, "requests that tried to leave this machine").toEqual([]);
  },

  apiAs: async ({ playwright }, use) => {
    const requests: Awaited<ReturnType<typeof playwright.request.newContext>>[] = [];
    await use(async (who) => {
      const request = await playwright.request.newContext();
      requests.push(request);
      return signedApi(request, who);
    });
    for (const request of requests) await request.dispose();
  },

  anonApi: async ({ request }, use) => {
    await use(new Api(request));
  },

  standins: async ({ request }, use) => {
    await use(new Standins(request));
  },
});

export { expect };

/** A path in the app, with the locale in front: at("/admin/teams") → /en/admin/teams. */
export function at(pathname: string): string {
  if (pathname === "" || pathname === "/") return `/${LOCALE}`;
  return `/${LOCALE}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

/**
 * Wait until the page has finished loading and redirecting: the network is quiet
 * and the URL has stopped changing.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("load");
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
  let last = page.url();
  let stableSince = Date.now();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    const now = page.url();
    if (now !== last) {
      last = now;
      stableSince = Date.now();
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    } else if (Date.now() - stableSince >= 600) {
      return;
    }
  }
}

export function pathOf(page: Page): string {
  return new URL(page.url()).pathname;
}

/**
 * The page rendered: no crash screen and no 404 screen. It then counts as covered
 * (unless the test is marked PLACEHOLDER_IDS).
 */
export async function expectRendered(page: Page): Promise<void> {
  await settle(page);
  await expect(page.getByText("This page could not load")).toHaveCount(0);
  await expect(page.getByText("This page does not exist.")).toHaveCount(0);
  recordPageCovered(page.url());
}

/**
 * Only for a page whose code is nothing but `notFound()` (kept so old links get
 * a proper 404): it shows the 404 screen, which is all it does. Counts as covered.
 */
export async function expectAlwaysNotFound(page: Page): Promise<void> {
  await expect(page.getByText("This page does not exist.")).toBeVisible({ timeout: 20_000 });
  recordPageCovered(page.url());
}

/** A page that only forwards: it reached `target` (a path or pattern). Counts `from` as covered. */
export async function expectRedirect(page: Page, from: string, target: string | RegExp): Promise<void> {
  await expect
    .poll(() => pathOf(page), { timeout: 20_000, message: `${from} should forward to ${target}` })
    .toMatch(typeof target === "string" ? new RegExp(`^${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) : target);
  await settle(page);
  recordPageCovered(new URL(from, page.url()).toString());
}

/** Signed-out visitors land on the home page with the sign-in dialog open. */
export async function expectSignIn(page: Page): Promise<void> {
  await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(`/${LOCALE}`);
  await expect(page.locator("input[type=password]").first()).toBeVisible();
}

export { API_URL };

/**
 * Hold the list's search for `q`, answered with what the server found before the
 * delete of `id`, until that delete is done: the race a click right after typing can
 * hit. Await `searched` before deleting and `released` before checking the list.
 */
export async function holdSearchUntilDeleted(page: Page, q: string, id: string): Promise<{ searched: Promise<void>; released: Promise<void> }> {
  let deleted!: () => void;
  let fetched!: () => void;
  let sent!: () => void;
  const done = new Promise<void>((resolve) => (deleted = resolve));
  const searched = new Promise<void>((resolve) => (fetched = resolve));
  const released = new Promise<void>((resolve) => (sent = resolve));
  page.on("response", (response) => {
    if (response.request().method() === "DELETE" && new URL(response.url()).pathname.endsWith(`/${id}`)) deleted();
  });
  await page.route(
    (url) => url.pathname.endsWith("/catalog") && url.searchParams.get("q") === q,
    async (route) => {
      const response = await route.fetch();
      fetched();
      await done;
      await route.fulfill({ response });
      sent();
    },
  );
  return { searched, released };
}

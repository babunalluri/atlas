/**
 * Every page × every kind of visitor: the page opens for those allowed, and
 * everyone else lands where the app sends them (sign-in, their own workspace,
 * their desk). Pages that need ids use made-up ones here, so they only check the
 * access rule; the module specs open them with real data.
 */
import { ACCESS_CASES } from "../../catalogue/access";
import { expectationFor, type Visitor } from "../../support/access";
import {
  expect,
  expectRedirect,
  expectRendered,
  expectSignIn,
  PLACEHOLDER_IDS,
  settle,
  test,
} from "../../support/fixtures";
import { fillPattern, pageRoutes } from "../../support/pages";

const VISITORS: Visitor[] = [
  "anon",
  "platformAdmin",
  "tenantAdmin",
  "builder",
  "supportL1",
  "supportL2",
  "member",
  "otherOrgMember",
];

const PLACEHOLDER = "00000000-0000-4000-8000-00000000e2e0";
const NO_ID_PARAMS = ["tenantSlug", "orgSlug", "sign-in", "sign-up"];

function placeholderValues(params: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const param of params) {
    if (param === "tenantSlug" || param === "orgSlug") values[param] = "acme";
    else if (param === "sign-in" || param === "sign-up") values[param] = "";
    else values[param] = PLACEHOLDER;
  }
  return values;
}

for (const route of pageRoutes()) {
  const needsIds = route.params.some((p) => !NO_ID_PARAMS.includes(p));
  test.describe(`${ACCESS_CASES.pageAccess} ${route.pattern}`, () => {
    for (const visitor of VISITORS) {
      const expectation = expectationFor(visitor, route);
      test(`${visitor}: ${expectation.kind}`, async ({ page: anonPage, pageAs }) => {
        if (needsIds) test.info().annotations.push(PLACEHOLDER_IDS);
        const page = visitor === "anon" ? anonPage : await pageAs(visitor);
        const url = fillPattern(route, placeholderValues(route.params));
        await page.goto(url);
        if (expectation.kind === "signin") {
          await expectSignIn(page);
          return;
        }
        if (expectation.kind === "redirect") {
          await expectRedirect(page, url, expectation.to);
          return;
        }
        await settle(page);
        expect(new URL(page.url()).pathname, "stays on the page").toBe(url.replace(/\/$/, "") || "/");
        if (needsIds) {
          // Made-up ids: the page may say "not found", but it must not crash.
          await expect(page.getByText("This page could not load")).toHaveCount(0);
          return;
        }
        await expectRendered(page);
      });
    }
  });
}

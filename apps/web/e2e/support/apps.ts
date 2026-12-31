/**
 * The browser half of the stand-in connected apps (Gmail, Outlook, LinkedIn). A
 * person's Connect opens Atlas's one-time start link, which sends the browser to the
 * provider's consent page. This takes that answer and, instead of letting the
 * browser go there, does what the provider would do once the person agreed (or
 * cancelled): sends the browser back to Atlas's callback with a code from the API's
 * stand-in, which checks it again in the token exchange. Nothing leaves this machine.
 */
import type { BrowserContext } from "@playwright/test";

import { API_URL } from "./env";

export type AppAccount = { email: string; name?: string; sub?: string };

export type ConsentOptions = {
  /** Cancel on the consent page. */
  deny?: boolean;
  /** Untick permissions: only these scopes are granted. */
  grantScopes?: string[];
  /** Every consent URL Atlas sent the browser to. */
  seen?: string[];
};

export const START = `${API_URL}/api/integrations/start`;

/** Answer every connect in this browser as `account` would, until `unroute`d. */
export async function standInApps(context: BrowserContext, account: AppAccount | null, options: ConsentOptions = {}): Promise<void> {
  await context.unroute(`${START}**`);
  await context.route(`${START}**`, async (route) => {
    const upstream = await route.fetch({ maxRedirects: 0 });
    const consent = upstream.headers()["location"] ?? "";
    // Refused starts go back to Atlas itself: let those through as they are.
    if (upstream.status() !== 302 || consent.startsWith("http://localhost")) {
      await route.fulfill({ response: upstream });
      return;
    }
    options.seen?.push(consent);
    const response = await context.request.post(`${API_URL}/e2e/apps/authorize`, {
      data: { authorize_url: consent, account, deny: Boolean(options.deny), grant_scopes: options.grantScopes ?? null },
    });
    if (response.status() !== 200) throw new Error(`stand-in consent page: ${response.status()} ${await response.text()}`);
    const { redirect } = (await response.json()) as { redirect: string };
    await route.fulfill({ status: 302, headers: { ...upstream.headers(), location: redirect } });
  });
}

/** The query of a consent URL. */
export function consentParams(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams.entries());
}

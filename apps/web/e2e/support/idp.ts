/**
 * The browser half of the stand-in sign-in provider. Atlas's API answers
 * `/auth/oidc/start` by sending the browser to Google or Microsoft. This takes
 * that answer and, instead of letting the browser go there, does what the
 * provider would do once the person picked an account: sends the browser back to
 * Atlas's callback with a code (from the API's stand-in, which checks it again
 * in the token exchange) or with an error. The browser never leaves this machine.
 */
import type { BrowserContext } from "@playwright/test";

import { API_URL } from "./env";

export type IdpAccount = {
  email?: string;
  name?: string;
  /** Google: whether Google verified the email (default true). */
  email_verified?: boolean;
  sub?: string;
  /** Microsoft: tenant and object id. */
  tid?: string;
  oid?: string;
  preferred_username?: string;
};

export async function standInProvider(
  context: BrowserContext,
  account: IdpAccount | null,
  /** `seen` collects every authorize URL Atlas sent the browser to. */
  options: { deny?: boolean; seen?: string[]; tamperState?: boolean } = {},
): Promise<void> {
  await context.route(`${API_URL}/auth/oidc/start**`, async (route) => {
    const upstream = await route.fetch({ maxRedirects: 0 });
    const authorizeUrl = upstream.headers()["location"];
    if (upstream.status() !== 302 || !authorizeUrl) {
      await route.fulfill({ response: upstream });
      return;
    }
    options.seen?.push(authorizeUrl);
    const response = await context.request.post(`${API_URL}/e2e/idp/authorize`, {
      data: { authorize_url: authorizeUrl, account, deny: Boolean(options.deny) },
    });
    if (response.status() !== 200) throw new Error(`stand-in provider: ${response.status()} ${await response.text()}`);
    let { redirect } = (await response.json()) as { redirect: string };
    if (options.tamperState) redirect = redirect.replace(/state=[^&]+/, "state=forged");
    // Keep the API's own headers (the flow cookie), only the destination changes.
    await route.fulfill({ status: 302, headers: { ...upstream.headers(), location: redirect } });
  });
}

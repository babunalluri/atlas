/**
 * The browser half of the stand-in sign-in provider. Atlas's API answers
 * `/auth/oidc/start` by sending the browser to Google or Microsoft. This takes
 * that answer and, instead of letting the browser go there, does what the
 * provider would do once the person picked an account: sends the browser back to
 * Atlas's callback with a code (from the API's stand-in, which checks it again
 * in the token exchange) or with an error. The browser never leaves this machine.
 */
import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";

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

/** An organization's own OIDC IdP (https://sso.e2e.example/<realm>): the issuer for a realm. */
export function orgIssuer(realm: string): string {
  return `https://sso.e2e.example/${realm}`;
}

/**
 * The browser half of an organization's OIDC sign-in: Atlas answers
 * `/auth/org/<slug>/oidc/start` by sending the browser to the org's IdP; this signs in
 * there as `account` (or refuses) and sends the browser back to Atlas's callback.
 */
export async function orgOidcProvider(
  context: BrowserContext,
  account: IdpAccount | null,
  options: { deny?: boolean; seen?: string[] } = {},
): Promise<void> {
  await context.route(`${API_URL}/auth/org/*/oidc/start**`, async (route) => {
    const upstream = await route.fetch({ maxRedirects: 0 });
    const authorizeUrl = upstream.headers()["location"];
    if (upstream.status() !== 302 || !authorizeUrl?.startsWith("https://sso.e2e.example/")) {
      await route.fulfill({ response: upstream });
      return;
    }
    options.seen?.push(authorizeUrl);
    const response = await context.request.post(`${API_URL}/e2e/idp/authorize`, {
      data: { authorize_url: authorizeUrl, account, deny: Boolean(options.deny) },
    });
    if (response.status() !== 200) throw new Error(`stand-in org IdP: ${response.status()} ${await response.text()}`);
    const { redirect } = (await response.json()) as { redirect: string };
    await route.fulfill({ status: 302, headers: { ...upstream.headers(), location: redirect } });
  });
}

export type SamlAccount = { email?: string; name_id?: string; first_name?: string; last_name?: string };
export type SamlOptions = {
  signing?: "assertion" | "response" | "both" | "none";
  wrong_key?: boolean;
  tamper_email?: string;
  issuer?: string;
  expired?: boolean;
};
export type SamlIdp = { entity_id: string; sso_url: string; slo_url: string; certificate: string };

/** The stand-in SAML IdP's entity id, URLs and certificate (what an admin pastes in). */
export async function samlIdp(request: APIRequestContext): Promise<SamlIdp> {
  return (await (await request.get(`${API_URL}/e2e/saml/idp`)).json()) as SamlIdp;
}

/** An auto-posting form, as an IdP's page posts its response to the ACS. */
function postForm(action: string, fields: Record<string, string>): string {
  const inputs = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`)
    .join("");
  return `<!doctype html><form method="post" action="${action}">${inputs}</form><script>document.forms[0].submit()</script>`;
}

/**
 * The browser half of an organization's SAML sign-in: Atlas answers
 * `/auth/saml/<slug>/login` by sending the browser to the IdP with an AuthnRequest; this
 * signs in there as `account` and posts the IdP's response to Atlas's ACS.
 */
export async function samlProvider(context: BrowserContext, account: SamlAccount, options: SamlOptions & { seen?: string[] } = {}): Promise<void> {
  const { seen, ...shape } = options;
  await context.route(`${API_URL}/auth/saml/*/login**`, async (route) => {
    const upstream = await route.fetch({ maxRedirects: 0 });
    const loginUrl = upstream.headers()["location"];
    if (upstream.status() !== 302 || !loginUrl) {
      await route.fulfill({ response: upstream });
      return;
    }
    seen?.push(loginUrl);
    const answer = await samlResponse(context.request, { login_url: loginUrl, account, ...shape });
    // Keep the API's own headers (the request cookie for the ACS); the page posts the response.
    const headers: Record<string, string> = { ...upstream.headers(), "content-type": "text/html" };
    delete headers["location"];
    await route.fulfill({ status: 200, headers, body: postForm(answer.acs_url, { SAMLResponse: answer.saml_response, RelayState: answer.relay_state }) });
  });
}

/** The response the stand-in IdP would post: for a request Atlas sent, or unsolicited (by slug). */
export async function samlResponse(
  request: APIRequestContext,
  body: { login_url?: string; slug?: string; account: SamlAccount } & SamlOptions,
): Promise<{ acs_url: string; saml_response: string; relay_state: string }> {
  const response = await request.post(`${API_URL}/e2e/saml/respond`, { data: body });
  if (response.status() !== 200) throw new Error(`stand-in SAML IdP: ${response.status()} ${await response.text()}`);
  return (await response.json()) as { acs_url: string; saml_response: string; relay_state: string };
}

/** Post an unsolicited response into this page, as an IdP-initiated sign-in does. */
export async function postSaml(page: Page, acsUrl: string, samlResponseValue: string, relayState = ""): Promise<void> {
  await page.setContent(postForm(acsUrl, { SAMLResponse: samlResponseValue, ...(relayState ? { RelayState: relayState } : {}) }));
}

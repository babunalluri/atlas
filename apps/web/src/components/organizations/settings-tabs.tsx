/**
 * The organization tabs that are plain settings: User Signup, Features, OIDC SSO,
 * SAML SSO, Embed and Wallet.
 */
import { useEffect, useState } from "react";

import { GrantCreditsForm } from "@/components/billing/GrantCreditsForm";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { CopyIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { Switch } from "@/components/ui/Switch";
import { formatApiError } from "@/lib/agentos/client";
import { getPlatformTenantWallet, grantPlatformTenantCredits } from "@/lib/api/admin";
import {
  checkDiscovery,
  deleteEmbed,
  deleteOidc,
  deleteSaml,
  formatPairs,
  getEmbed,
  getFeatures,
  getOidc,
  getSaml,
  getSignup,
  parseDomains,
  parseOrigins,
  parsePairs,
  saveEmbed,
  saveFeatures,
  saveOidc,
  saveSaml,
  saveSignup,
  type EmbedSettings,
  type NameIdFormat,
  type OidcSettings,
  type OrgFeature,
  type Organization,
  type SamlSettings,
  type SignupRole,
} from "@/lib/api/organizations";
import type { PlatformTenantWallet } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";

type Status = { error: string | null; notice: string | null; busy: boolean };
const IDLE: Status = { error: null, notice: null, busy: false };

/** Load once per organization; null until loaded. */
function useLoaded<T>(load: (token: string) => Promise<T>, deps: unknown[]) {
  const { getAccessToken } = useAgentOsToken();
  const [value, setValue] = useState<T | null>(null);
  // The last value the server sent. Text boxes refill from it, never from local edits, so
  // flipping a switch doesn't wipe what someone is typing.
  const [fresh, setFresh] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setValue(null);
    setFresh(null);
    void (async () => {
      try {
        const loaded = await load(await getAccessToken());
        if (!cancelled) {
          setValue(loaded);
          setFresh(loaded);
        }
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load"));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  const replace = (next: T) => {
    setValue(next);
    setFresh(next);
  };
  return { value, setValue, fresh, replace, error };
}

function Messages({ status }: { status: Status }) {
  return (
    <>
      {status.notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {status.notice}
        </p>
      ) : null}
      {status.error ? <FieldError message={status.error} /> : null}
    </>
  );
}

function Toggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <div>
        <p className="text-sm font-medium">{label}</p>
        {hint ? <p className="text-xs text-slate-muted">{hint}</p> : null}
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <p className="th-label">{label}</p>
        <p className="mono-cell truncate text-xs" title={value}>
          {value}
        </p>
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => setCopied(true));
        }}
      >
        <CopyIcon />
      </Button>
      {copied ? <span className="text-xs text-teal">Copied</span> : null}
    </div>
  );
}

function RolePicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: SignupRole;
  onChange: (value: SignupRole) => void;
}) {
  return (
    <div className="w-44">
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value as SignupRole)}>
        <option value="end_user">Member</option>
        <option value="builder">Builder</option>
      </Select>
    </div>
  );
}

function Panel({ children }: { children: React.ReactNode }) {
  return <section className="space-y-4 rounded-xl border border-line bg-raised/40 p-4">{children}</section>;
}

function Loading({ error }: { error: string | null }) {
  return error ? <FieldError message={error} /> : <p className="text-sm text-slate-muted">Loading…</p>;
}

// ---- User Signup ----------------------------------------------------------------------------

export function SignupTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded((token) => getSignup(token, org.id), [org.id]);
  const [domains, setDomains] = useState("");
  const [status, setStatus] = useState(IDLE);
  useEffect(() => {
    if (loaded.fresh) setDomains(loaded.fresh.domains.join("\n"));
  }, [loaded.fresh]);
  if (!loaded.value) return <Loading error={loaded.error} />;
  const settings = loaded.value;

  async function save() {
    setStatus({ ...IDLE, busy: true });
    try {
      const saved = await saveSignup(await getAccessToken(), org.id, {
        ...settings,
        domains: parseDomains(domains),
      });
      loaded.replace(saved);
      setStatus({ ...IDLE, notice: "Sign-up settings saved" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not save") });
    }
  }

  return (
    <Panel>
      <p className="max-w-3xl text-sm text-slate-muted">
        People with an email at these domains can join {org.name} by signing in with Google or
        Microsoft. Public mail domains (gmail.com and the like) can't be used, and each domain
        belongs to one organization.
      </p>
      <Toggle
        label="Allow sign-up"
        checked={settings.enabled}
        onChange={(enabled) => loaded.setValue({ ...settings, enabled })}
      />
      <div>
        <Label htmlFor="signup-domains">Email domains</Label>
        <Textarea
          id="signup-domains"
          value={domains}
          placeholder={"example.com\nsales.example.com"}
          onChange={(e) => setDomains(e.target.value)}
        />
        <FieldHint>One per line.</FieldHint>
      </div>
      <div>
        <Label htmlFor="signup-role">New people join as</Label>
        <RolePicker
          id="signup-role"
          value={settings.role}
          onChange={(role) => loaded.setValue({ ...settings, role })}
        />
      </div>
      <Messages status={status} />
      <Button variant="accent" size="sm" icon={<SaveIcon />} disabled={status.busy} onClick={() => void save()}>
        Save
      </Button>
    </Panel>
  );
}

// ---- Features -------------------------------------------------------------------------------

export function FeaturesTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded((token) => getFeatures(token, org.id), [org.id]);
  const [status, setStatus] = useState(IDLE);
  if (!loaded.value) return <Loading error={loaded.error} />;

  async function flip(feature: OrgFeature, on: boolean) {
    setStatus({ ...IDLE, busy: true });
    try {
      loaded.setValue(await saveFeatures(await getAccessToken(), org.id, { [feature.key]: on }));
      setStatus({ ...IDLE, notice: `${feature.label} turned ${on ? "on" : "off"}` });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not change it") });
    }
  }

  return (
    <Panel>
      <p className="max-w-3xl text-sm text-slate-muted">
        Switch an area off and {org.name} loses its pages, and its agents and tools stop using
        it, within half a minute.
      </p>
      <ul className="divide-y divide-line/60" aria-label="Features">
        {loaded.value.map((feature) => (
          <li key={feature.key} className="py-2">
            <Toggle
              label={feature.label}
              hint={feature.hint}
              checked={feature.on}
              onChange={(on) => void flip(feature, on)}
            />
          </li>
        ))}
      </ul>
      <Messages status={status} />
    </Panel>
  );
}

// ---- OIDC SSO -------------------------------------------------------------------------------

export function OidcTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded((token) => getOidc(token, org.id), [org.id]);
  const [secret, setSecret] = useState("");
  const [params, setParams] = useState("");
  const [endpoints, setEndpoints] = useState("");
  const [domains, setDomains] = useState("");
  const [status, setStatus] = useState(IDLE);
  useEffect(() => {
    if (!loaded.fresh) return;
    setParams(formatPairs(loaded.fresh.extraParams));
    setEndpoints(formatPairs(loaded.fresh.endpoints));
    setDomains(loaded.fresh.signupDomains.join("\n"));
  }, [loaded.fresh]);
  if (!loaded.value) return <Loading error={loaded.error} />;
  const s = loaded.value;
  const set = (changes: Partial<OidcSettings>) => loaded.setValue({ ...s, ...changes });

  async function save(clearSecret = false) {
    setStatus({ ...IDLE, busy: true });
    try {
      const saved = await saveOidc(await getAccessToken(), org.id, {
        ...s,
        clientSecret: secret,
        clearClientSecret: clearSecret,
        extraParams: parsePairs(params),
        endpoints: parsePairs(endpoints),
        signupDomains: parseDomains(domains),
      });
      loaded.replace(saved);
      setSecret("");
      setStatus({ ...IDLE, notice: "OIDC settings saved" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not save") });
    }
  }

  async function check() {
    setStatus({ ...IDLE, busy: true });
    try {
      const result = await checkDiscovery(await getAccessToken(), org.id, s.issuer);
      setStatus(
        result.ok
          ? { ...IDLE, notice: `Discovery works: ${Object.keys(result.endpoints).length} endpoints found` }
          : { ...IDLE, error: `Discovery failed: ${result.error ?? "unknown"}` },
      );
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not check") });
    }
  }

  async function remove() {
    setStatus({ ...IDLE, busy: true });
    try {
      await deleteOidc(await getAccessToken(), org.id);
      loaded.replace(await getOidc(await getAccessToken(), org.id));
      setStatus({ ...IDLE, notice: "OIDC removed" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not remove") });
    }
  }

  return (
    <Panel>
      <p className="max-w-3xl text-sm text-slate-muted">
        Let {org.name}&apos;s people sign in with their own OpenID Connect provider. Give the
        provider this callback address.
      </p>
      <CopyRow label="Callback URL" value={s.callbackUrl} />
      <CopyRow label="Sign-in link" value={s.loginUrl} />
      <Toggle label="Enabled" checked={s.enabled} onChange={(enabled) => set({ enabled })} />
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <Label htmlFor="oidc-issuer">Issuer</Label>
          <Input id="oidc-issuer" value={s.issuer} placeholder="https://login.example.com" onChange={(e) => set({ issuer: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="oidc-client">Client ID</Label>
          <Input id="oidc-client" value={s.clientId} onChange={(e) => set({ clientId: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="oidc-secret" hint={s.hasClientSecret ? "Saved — type to replace" : "Not set"}>
            Client secret
          </Label>
          <Input
            id="oidc-secret"
            type="password"
            autoComplete="off"
            value={secret}
            placeholder={s.hasClientSecret ? "••••••••" : ""}
            onChange={(e) => setSecret(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="oidc-scopes">Scopes</Label>
          <Input id="oidc-scopes" value={s.scopes} onChange={(e) => set({ scopes: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="oidc-subject">Match people by</Label>
          <div className="w-44">
            <Select
              id="oidc-subject"
              value={s.subjectClaim}
              onChange={(e) => set({ subjectClaim: e.target.value as "email" | "sub" })}
            >
              <option value="email">Email</option>
              <option value="sub">Subject (sub)</option>
            </Select>
          </div>
        </div>
        <div>
          <Label htmlFor="oidc-email-claim">Email claim</Label>
          <Input id="oidc-email-claim" value={s.emailClaim} placeholder="email" onChange={(e) => set({ emailClaim: e.target.value })} />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <Label htmlFor="oidc-params">Extra parameters</Label>
          <Textarea id="oidc-params" value={params} placeholder="prompt=login" onChange={(e) => setParams(e.target.value)} />
          <FieldHint>key=value, one per line.</FieldHint>
        </div>
        <div>
          <Label htmlFor="oidc-endpoints">Endpoints (when discovery isn&apos;t available)</Label>
          <Textarea
            id="oidc-endpoints"
            value={endpoints}
            placeholder={"authorization_endpoint=https://…\ntoken_endpoint=https://…\njwks_uri=https://…"}
            onChange={(e) => setEndpoints(e.target.value)}
          />
        </div>
      </div>
      <Toggle
        label="Keep the provider's tokens"
        hint="Saved encrypted in each person's own vault, for their Python tools."
        checked={s.keepTokens}
        onChange={(keepTokens) => set({ keepTokens })}
      />
      <Toggle
        label="Let new people join"
        hint="Someone the provider vouches for, with an email at these domains, gets an account."
        checked={s.allowSignup}
        onChange={(allowSignup) => set({ allowSignup })}
      />
      {s.allowSignup ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <Label htmlFor="oidc-domains">Email domains</Label>
            <Textarea id="oidc-domains" value={domains} onChange={(e) => setDomains(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="oidc-role">New people join as</Label>
            <RolePicker id="oidc-role" value={s.signupRole} onChange={(signupRole) => set({ signupRole })} />
          </div>
        </div>
      ) : null}
      <Messages status={status} />
      <div className="flex flex-wrap gap-2">
        <Button variant="accent" size="sm" icon={<SaveIcon />} disabled={status.busy} onClick={() => void save()}>
          Save
        </Button>
        <Button variant="secondary" size="sm" disabled={status.busy || !s.issuer.trim()} onClick={() => void check()}>
          Check discovery
        </Button>
        {s.hasClientSecret ? (
          <Button variant="secondary" size="sm" disabled={status.busy} onClick={() => void save(true)}>
            Remove secret
          </Button>
        ) : null}
        {s.configured ? (
          <Button variant="danger" size="sm" icon={<TrashIcon />} disabled={status.busy} onClick={() => void remove()}>
            Remove OIDC
          </Button>
        ) : null}
      </div>
    </Panel>
  );
}

// ---- SAML SSO -------------------------------------------------------------------------------

export function SamlTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded((token) => getSaml(token, org.id), [org.id]);
  const [domains, setDomains] = useState("");
  const [status, setStatus] = useState(IDLE);
  useEffect(() => {
    if (loaded.fresh) setDomains(loaded.fresh.signupDomains.join("\n"));
  }, [loaded.fresh]);
  if (!loaded.value) return <Loading error={loaded.error} />;
  const s = loaded.value;
  const set = (changes: Partial<SamlSettings>) => loaded.setValue({ ...s, ...changes });
  const sp = s.serviceProvider;

  async function save() {
    setStatus({ ...IDLE, busy: true });
    try {
      loaded.replace(
        await saveSaml(await getAccessToken(), org.id, { ...s, signupDomains: parseDomains(domains) }),
      );
      setStatus({ ...IDLE, notice: "SAML settings saved" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not save") });
    }
  }

  async function remove() {
    setStatus({ ...IDLE, busy: true });
    try {
      await deleteSaml(await getAccessToken(), org.id);
      loaded.replace(await getSaml(await getAccessToken(), org.id));
      setStatus({ ...IDLE, notice: "SAML removed" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not remove") });
    }
  }

  return (
    <Panel>
      <p className="max-w-3xl text-sm text-slate-muted">
        Let {org.name}&apos;s people sign in with their SAML identity provider. Give the provider
        these addresses, or the metadata link.
      </p>
      <CopyRow label="Entity ID / metadata" value={sp.metadataUrl} />
      <CopyRow label="Assertion consumer service (ACS)" value={sp.acsUrl} />
      <CopyRow label="Single logout" value={sp.slsUrl} />
      <CopyRow label="Sign-in link" value={sp.loginUrl} />
      <Toggle label="Enabled" checked={s.enabled} onChange={(enabled) => set({ enabled })} />
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <Label htmlFor="saml-entity">Identity provider entity ID</Label>
          <Input id="saml-entity" value={s.idpEntityId} onChange={(e) => set({ idpEntityId: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="saml-sso">Sign-in URL</Label>
          <Input id="saml-sso" value={s.idpSsoUrl} onChange={(e) => set({ idpSsoUrl: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="saml-slo">Sign-out URL (optional)</Label>
          <Input id="saml-slo" value={s.idpSloUrl} onChange={(e) => set({ idpSloUrl: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="saml-nameid">Name ID format</Label>
          <div className="w-44">
            <Select
              id="saml-nameid"
              value={s.nameIdFormat}
              onChange={(e) => set({ nameIdFormat: e.target.value as NameIdFormat })}
            >
              <option value="emailAddress">Email address</option>
              <option value="persistent">Persistent</option>
              <option value="transient">Transient</option>
              <option value="unspecified">Unspecified</option>
            </Select>
          </div>
        </div>
      </div>
      <div>
        <Label htmlFor="saml-cert">Identity provider certificate</Label>
        <Textarea
          id="saml-cert"
          className="mono-cell min-h-32 text-xs"
          value={s.idpCertPem}
          placeholder="-----BEGIN CERTIFICATE-----"
          onChange={(e) => set({ idpCertPem: e.target.value })}
        />
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <div>
          <Label htmlFor="saml-email">Email attribute</Label>
          <Input id="saml-email" value={s.emailAttribute} placeholder="email" onChange={(e) => set({ emailAttribute: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="saml-first">First name attribute</Label>
          <Input id="saml-first" value={s.firstNameAttribute} onChange={(e) => set({ firstNameAttribute: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="saml-last">Last name attribute</Label>
          <Input id="saml-last" value={s.lastNameAttribute} onChange={(e) => set({ lastNameAttribute: e.target.value })} />
        </div>
      </div>
      <Toggle
        label="Require a signed assertion"
        checked={s.wantAssertionsSigned}
        onChange={(wantAssertionsSigned) => set({ wantAssertionsSigned })}
      />
      <Toggle
        label="Require a signed response"
        hint="At least one of the two is required."
        checked={s.wantResponseSigned}
        onChange={(wantResponseSigned) => set({ wantResponseSigned })}
      />
      <Toggle
        label="Accept sign-ins started at the identity provider"
        hint="Off by default: an unasked response can sign a browser in to someone else's account. Turn on only if people start from the IdP's app list."
        checked={s.allowIdpInitiated}
        onChange={(allowIdpInitiated) => set({ allowIdpInitiated })}
      />
      <Toggle
        label="Let new people join"
        checked={s.allowSignup}
        onChange={(allowSignup) => set({ allowSignup })}
      />
      {s.allowSignup ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <Label htmlFor="saml-domains">Email domains</Label>
            <Textarea id="saml-domains" value={domains} onChange={(e) => setDomains(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="saml-role">New people join as</Label>
            <RolePicker id="saml-role" value={s.signupRole} onChange={(signupRole) => set({ signupRole })} />
          </div>
        </div>
      ) : null}
      <Messages status={status} />
      <div className="flex flex-wrap gap-2">
        <Button variant="accent" size="sm" icon={<SaveIcon />} disabled={status.busy} onClick={() => void save()}>
          Save
        </Button>
        {s.configured ? (
          <a
            href={sp.testLoginUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center rounded-md border border-line px-3 py-1.5 text-sm hover:bg-mist"
          >
            Test sign-in
          </a>
        ) : null}
        {s.configured ? (
          <Button variant="danger" size="sm" icon={<TrashIcon />} disabled={status.busy} onClick={() => void remove()}>
            Remove SAML
          </Button>
        ) : null}
      </div>
      {s.configured ? (
        <FieldHint>Test sign-in checks the setup with your provider and signs nobody in.</FieldHint>
      ) : null}
    </Panel>
  );
}

// ---- Embed ----------------------------------------------------------------------------------

export function EmbedTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded((token) => getEmbed(token, org.id), [org.id]);
  const [origins, setOrigins] = useState("");
  const [headers, setHeaders] = useState("");
  const [status, setStatus] = useState(IDLE);
  useEffect(() => {
    if (loaded.fresh) setOrigins(loaded.fresh.allowedOrigins.join("\n"));
  }, [loaded.fresh]);
  if (!loaded.value) return <Loading error={loaded.error} />;
  const s = loaded.value;
  const set = (changes: Partial<EmbedSettings>) => loaded.setValue({ ...s, ...changes });

  async function save(clearHeaders = false) {
    setStatus({ ...IDLE, busy: true });
    try {
      const typed = parsePairs(headers.replace(/:\s*/g, "="));
      loaded.replace(
        await saveEmbed(await getAccessToken(), org.id, {
          ...s,
          allowedOrigins: parseOrigins(origins),
          headers: clearHeaders ? {} : Object.keys(typed).length ? typed : undefined,
        }),
      );
      setHeaders("");
      setStatus({ ...IDLE, notice: "Embed settings saved" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not save") });
    }
  }

  async function remove() {
    setStatus({ ...IDLE, busy: true });
    try {
      await deleteEmbed(await getAccessToken(), org.id);
      loaded.replace(await getEmbed(await getAccessToken(), org.id));
      setStatus({ ...IDLE, notice: "Embedding removed; embedded sessions ended" });
    } catch (reason) {
      setStatus({ ...IDLE, error: formatApiError(reason, "Could not remove") });
    }
  }

  return (
    <Panel>
      <p className="max-w-3xl text-sm text-slate-muted">
        Show {org.name}&apos;s workspace inside its own app. The app frames the address below and
        hands over a sign-in token by postMessage; Atlas checks it with the app before signing
        the person in. Embedded sessions last up to 8 hours.
      </p>
      <CopyRow label="Embed URL" value={s.embedUrl} />
      <div>
        <Label htmlFor="embed-origins">Allowed origins</Label>
        <Textarea
          id="embed-origins"
          value={origins}
          placeholder="https://app.example.com"
          onChange={(e) => setOrigins(e.target.value)}
        />
        <FieldHint>One per line; https only (http is fine for localhost). No wildcards.</FieldHint>
      </div>
      <Toggle
        label="Sign in with the app's token"
        hint="Atlas sends the token to your verify URL; a 200 answer names the person."
        checked={s.tokenSignin}
        onChange={(tokenSignin) => set({ tokenSignin })}
      />
      {s.tokenSignin ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <Label htmlFor="embed-verify">Verify URL</Label>
            <Input id="embed-verify" value={s.verifyUrl} placeholder="https://app.example.com/api/me" onChange={(e) => set({ verifyUrl: e.target.value })} />
          </div>
          <div className="flex gap-4">
            <div>
              <Label htmlFor="embed-method">Method</Label>
              <div className="w-28">
                <Select id="embed-method" value={s.verifyMethod} onChange={(e) => set({ verifyMethod: e.target.value as "GET" | "POST" })}>
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                </Select>
              </div>
            </div>
            <div>
              <Label htmlFor="embed-timeout">Timeout (s)</Label>
              <Input
                id="embed-timeout"
                type="number"
                min={1}
                max={10}
                className="w-24"
                value={s.timeoutSeconds}
                onChange={(e) => set({ timeoutSeconds: Number(e.target.value) || 5 })}
              />
            </div>
          </div>
          <div>
            <Label htmlFor="embed-field">User id field in the answer</Label>
            <Input id="embed-field" value={s.userIdField} placeholder="email or user.email" onChange={(e) => set({ userIdField: e.target.value })} />
          </div>
          <div>
            <Label htmlFor="embed-template">…or a template</Label>
            <Input id="embed-template" value={s.userIdTemplate} placeholder="{username}@example.com" onChange={(e) => set({ userIdTemplate: e.target.value })} />
          </div>
          <div className="md:col-span-2">
            <Label
              htmlFor="embed-headers"
              hint={s.headerNames.length ? `Saved: ${s.headerNames.join(", ")} — type to replace` : "None"}
            >
              Extra headers for the verify call
            </Label>
            <Textarea
              id="embed-headers"
              value={headers}
              placeholder="X-Api-Key: …"
              onChange={(e) => setHeaders(e.target.value)}
            />
            <FieldHint>Name: value, one per line. Values are hidden once saved.</FieldHint>
          </div>
          <Toggle
            label="Lowercase the user id"
            checked={s.lowercaseUserId}
            onChange={(lowercaseUserId) => set({ lowercaseUserId })}
          />
        </div>
      ) : null}
      <Toggle
        label="Sign in with an OIDC ID token"
        hint="The app hands over a freshly issued ID token (at most 10 minutes old) from this organization's OIDC provider. OIDC SSO must be set up and turned on."
        checked={s.idTokenSignin}
        onChange={(idTokenSignin) => set({ idTokenSignin })}
      />
      <Messages status={status} />
      <div className="flex flex-wrap gap-2">
        <Button variant="accent" size="sm" icon={<SaveIcon />} disabled={status.busy} onClick={() => void save()}>
          Save
        </Button>
        {s.headerNames.length ? (
          <Button variant="secondary" size="sm" disabled={status.busy} onClick={() => void save(true)}>
            Remove headers
          </Button>
        ) : null}
        {s.configured ? (
          <Button variant="danger" size="sm" icon={<TrashIcon />} disabled={status.busy} onClick={() => void remove()}>
            Remove embedding
          </Button>
        ) : null}
      </div>
    </Panel>
  );
}

// ---- Wallet ---------------------------------------------------------------------------------

export function WalletTab({ org }: { org: Organization }) {
  const { getAccessToken } = useAgentOsToken();
  const loaded = useLoaded<PlatformTenantWallet>(
    (token) => getPlatformTenantWallet(token, org.id),
    [org.id],
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const wallet = loaded.value;

  async function grant(credits: number, description: string) {
    setBusy(true);
    try {
      loaded.setValue(
        await grantPlatformTenantCredits(await getAccessToken(), org.id, { credits, description }),
      );
      setNotice(`Granted ${credits.toLocaleString()} credits`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel>
      <div className="flex flex-wrap gap-6">
        <div>
          <p className="th-label">Available credits</p>
          <p className="font-display text-2xl font-semibold">
            {wallet ? wallet.availableCredits.toLocaleString() : "—"}
          </p>
        </div>
        {wallet ? (
          <div>
            <p className="th-label">Subscription</p>
            <Badge tone="info">{wallet.subscriptionStatus || "none"}</Badge>
          </div>
        ) : null}
      </div>
      {notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {notice}
        </p>
      ) : null}
      {loaded.error ? <FieldError message={loaded.error} /> : null}
      <GrantCreditsForm
        label="Grant free credits"
        hint="Added at once, at no charge."
        balanceLabel="Organization balance"
        availableCredits={wallet?.availableCredits ?? null}
        balanceLoading={loaded.value === null && !loaded.error}
        defaultCredits="50000"
        defaultDescription="Free credits from platform admin"
        presets={[10_000, 25_000, 50_000, 100_000]}
        busy={busy}
        disabled={!org.isActive}
        onGrant={grant}
      />
    </Panel>
  );
}

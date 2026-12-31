/**
 * Organizations (platform admins only): the list, and each organization's settings that
 * only the platform changes — User Signup, Features, its own OIDC and SAML sign-in,
 * embedding, importing models, wings, teams and flows, and adding people in bulk.
 *
 * Members, wings and the wallet use the ordinary APIs with the organization picked by
 * `orgToken(token, orgId)`. Secrets (OIDC client secret, embed verify headers) are
 * write-only: the API never sends them back.
 */
import { apiFetch } from "@/lib/agentos/client";
import { packAccessContext, unpackAccessContext } from "@/lib/auth/access-context";

const BASE = "/admin/platform/organizations";
const seg = encodeURIComponent;

/** An access token that acts inside another organization (platform admins only). */
export function orgToken(token: string, orgId: string): string {
  // Replace any workspace already picked ("Open workspace") rather than stacking on it.
  return packAccessContext(unpackAccessContext(token).token, orgId);
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
  members: number;
  signupEnabled: boolean;
  createdAt: string;
}

export interface OrganizationSummary {
  total: number;
  active: number;
  inactive: number;
  members: number;
}

type RawOrg = {
  id: string;
  name: string;
  slug: string;
  is_active: boolean;
  members: number;
  signup_enabled: boolean;
  created_at: string;
};

function mapOrg(raw: RawOrg): Organization {
  return {
    id: raw.id,
    name: raw.name,
    slug: raw.slug,
    isActive: raw.is_active,
    members: raw.members,
    signupEnabled: raw.signup_enabled,
    createdAt: raw.created_at,
  };
}

export async function listOrganizations(token: string): Promise<Organization[]> {
  return (await apiFetch<RawOrg[]>(BASE, { accessToken: token })).map(mapOrg);
}

export async function organizationSummary(token: string): Promise<OrganizationSummary> {
  return apiFetch<OrganizationSummary>(`${BASE}/summary`, { accessToken: token });
}

export async function getOrganization(token: string, orgId: string): Promise<Organization> {
  return mapOrg(await apiFetch<RawOrg>(`${BASE}/${seg(orgId)}`, { accessToken: token }));
}

export interface OrganizationInput {
  name: string;
  ownerEmail?: string;
  ownerName?: string;
  ownerPassword?: string;
}

export async function createOrganization(
  token: string,
  input: OrganizationInput,
): Promise<Organization> {
  const owner = input.ownerEmail?.trim();
  return mapOrg(
    await apiFetch<RawOrg>(BASE, {
      accessToken: token,
      method: "POST",
      body: {
        name: input.name.trim(),
        ...(owner
          ? {
              owner_email: owner,
              owner_name: input.ownerName?.trim() || null,
              owner_password: input.ownerPassword ?? "",
            }
          : {}),
      },
    }),
  );
}

export async function updateOrganization(
  token: string,
  orgId: string,
  changes: { name?: string; isActive?: boolean },
): Promise<Organization> {
  return mapOrg(
    await apiFetch<RawOrg>(`${BASE}/${seg(orgId)}`, {
      accessToken: token,
      method: "PATCH",
      body: {
        ...(changes.name !== undefined ? { name: changes.name.trim() } : {}),
        ...(changes.isActive !== undefined ? { is_active: changes.isActive } : {}),
      },
    }),
  );
}

// ---- User Signup -------------------------------------------------------------------------

export type SignupRole = "end_user" | "builder";

export interface SignupSettings {
  enabled: boolean;
  domains: string[];
  role: SignupRole;
}

export async function getSignup(token: string, orgId: string): Promise<SignupSettings> {
  return apiFetch<SignupSettings>(`${BASE}/${seg(orgId)}/signup`, { accessToken: token });
}

export async function saveSignup(
  token: string,
  orgId: string,
  settings: SignupSettings,
): Promise<SignupSettings> {
  return apiFetch<SignupSettings>(`${BASE}/${seg(orgId)}/signup`, {
    accessToken: token,
    method: "PUT",
    body: settings,
  });
}

/** Domains typed one per line or separated by commas or spaces; "@" and case ignored. */
export function parseDomains(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    const domain = part.trim().toLowerCase().replace(/^@/, "");
    if (domain) seen.add(domain);
  }
  return [...seen];
}

// ---- Features ----------------------------------------------------------------------------

export interface OrgFeature {
  key: string;
  label: string;
  hint: string;
  on: boolean;
}

export async function getFeatures(token: string, orgId: string): Promise<OrgFeature[]> {
  return apiFetch<OrgFeature[]>(`${BASE}/${seg(orgId)}/features`, { accessToken: token });
}

export async function saveFeatures(
  token: string,
  orgId: string,
  features: Record<string, boolean>,
): Promise<OrgFeature[]> {
  return apiFetch<OrgFeature[]>(`${BASE}/${seg(orgId)}/features`, {
    accessToken: token,
    method: "PUT",
    body: { features },
  });
}

// ---- OIDC SSO ----------------------------------------------------------------------------

export interface OidcSettings {
  configured: boolean;
  enabled: boolean;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  scopes: string;
  endpoints: Record<string, string>;
  subjectClaim: "email" | "sub";
  extraParams: Record<string, string>;
  keepTokens: boolean;
  emailClaim: string;
  firstNameClaim: string;
  lastNameClaim: string;
  allowSignup: boolean;
  signupDomains: string[];
  signupRole: SignupRole;
  callbackUrl: string;
  loginUrl: string;
}

export interface OidcInput {
  enabled: boolean;
  issuer: string;
  clientId: string;
  /** Leave undefined (or blank) to keep the saved secret. */
  clientSecret?: string;
  clearClientSecret?: boolean;
  scopes: string;
  endpoints: Record<string, string>;
  subjectClaim: "email" | "sub";
  extraParams: Record<string, string>;
  keepTokens: boolean;
  emailClaim: string;
  firstNameClaim: string;
  lastNameClaim: string;
  allowSignup: boolean;
  signupDomains: string[];
  signupRole: SignupRole;
}

type RawOidc = {
  configured: boolean;
  enabled: boolean;
  issuer: string;
  client_id: string;
  has_client_secret: boolean;
  scopes: string;
  endpoints: Record<string, string>;
  subject_claim: "email" | "sub";
  extra_params: Record<string, string>;
  keep_tokens: boolean;
  email_claim: string;
  first_name_claim: string;
  last_name_claim: string;
  allow_signup: boolean;
  signup_domains: string[];
  signup_role: SignupRole;
  callback_url: string;
  login_url: string;
};

function mapOidc(raw: RawOidc): OidcSettings {
  return {
    configured: raw.configured,
    enabled: raw.enabled,
    issuer: raw.issuer,
    clientId: raw.client_id,
    hasClientSecret: raw.has_client_secret,
    scopes: raw.scopes,
    endpoints: raw.endpoints ?? {},
    subjectClaim: raw.subject_claim,
    extraParams: raw.extra_params ?? {},
    keepTokens: raw.keep_tokens,
    emailClaim: raw.email_claim,
    firstNameClaim: raw.first_name_claim,
    lastNameClaim: raw.last_name_claim,
    allowSignup: raw.allow_signup,
    signupDomains: raw.signup_domains ?? [],
    signupRole: raw.signup_role,
    callbackUrl: raw.callback_url,
    loginUrl: raw.login_url,
  };
}

export function oidcBody(input: OidcInput): Record<string, unknown> {
  const secret = input.clientSecret?.trim();
  return {
    enabled: input.enabled,
    issuer: input.issuer.trim(),
    client_id: input.clientId.trim(),
    client_secret: secret ? secret : null,
    clear_client_secret: Boolean(input.clearClientSecret),
    scopes: input.scopes.trim(),
    endpoints: input.endpoints,
    subject_claim: input.subjectClaim,
    extra_params: input.extraParams,
    keep_tokens: input.keepTokens,
    email_claim: input.emailClaim.trim(),
    first_name_claim: input.firstNameClaim.trim(),
    last_name_claim: input.lastNameClaim.trim(),
    allow_signup: input.allowSignup,
    signup_domains: input.signupDomains,
    signup_role: input.signupRole,
  };
}

export async function getOidc(token: string, orgId: string): Promise<OidcSettings> {
  return mapOidc(await apiFetch<RawOidc>(`${BASE}/${seg(orgId)}/oidc`, { accessToken: token }));
}

export async function saveOidc(
  token: string,
  orgId: string,
  input: OidcInput,
): Promise<OidcSettings> {
  return mapOidc(
    await apiFetch<RawOidc>(`${BASE}/${seg(orgId)}/oidc`, {
      accessToken: token,
      method: "PUT",
      body: oidcBody(input),
    }),
  );
}

export async function deleteOidc(token: string, orgId: string): Promise<void> {
  await apiFetch<void>(`${BASE}/${seg(orgId)}/oidc`, { accessToken: token, method: "DELETE" });
}

export interface DiscoveryCheck {
  ok: boolean;
  issuer: string;
  endpoints: Record<string, string>;
  error: string | null;
}

export async function checkDiscovery(
  token: string,
  orgId: string,
  issuer: string,
): Promise<DiscoveryCheck> {
  return apiFetch<DiscoveryCheck>(`${BASE}/${seg(orgId)}/oidc/check`, {
    accessToken: token,
    method: "POST",
    body: { issuer: issuer.trim() },
  });
}

/** "key=value" lines into an object; blank lines ignored. */
export function parsePairs(text: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (key) pairs[key] = line.slice(at + 1).trim();
  }
  return pairs;
}

export function formatPairs(pairs: Record<string, string>): string {
  return Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

// ---- SAML SSO ----------------------------------------------------------------------------

export type NameIdFormat = "emailAddress" | "persistent" | "transient" | "unspecified";

export interface ServiceProviderInfo {
  entityId: string;
  metadataUrl: string;
  acsUrl: string;
  slsUrl: string;
  loginUrl: string;
  testLoginUrl: string;
}

export interface SamlSettings {
  configured: boolean;
  enabled: boolean;
  idpEntityId: string;
  idpSsoUrl: string;
  idpSloUrl: string;
  idpCertPem: string;
  nameIdFormat: NameIdFormat;
  wantAssertionsSigned: boolean;
  wantResponseSigned: boolean;
  allowIdpInitiated: boolean;
  emailAttribute: string;
  firstNameAttribute: string;
  lastNameAttribute: string;
  allowSignup: boolean;
  signupDomains: string[];
  signupRole: SignupRole;
  serviceProvider: ServiceProviderInfo;
}

export type SamlInput = Omit<SamlSettings, "configured" | "serviceProvider">;

type RawSaml = {
  configured: boolean;
  enabled: boolean;
  idp_entity_id: string;
  idp_sso_url: string;
  idp_slo_url: string;
  idp_cert_pem: string;
  name_id_format: NameIdFormat;
  want_assertions_signed: boolean;
  want_response_signed: boolean;
  allow_idp_initiated: boolean;
  email_attribute: string;
  first_name_attribute: string;
  last_name_attribute: string;
  allow_signup: boolean;
  signup_domains: string[];
  signup_role: SignupRole;
  service_provider: {
    entity_id: string;
    metadata_url: string;
    acs_url: string;
    sls_url: string;
    login_url: string;
    test_login_url: string;
  };
};

function mapSaml(raw: RawSaml): SamlSettings {
  const sp = raw.service_provider;
  return {
    configured: raw.configured,
    enabled: raw.enabled,
    idpEntityId: raw.idp_entity_id,
    idpSsoUrl: raw.idp_sso_url,
    idpSloUrl: raw.idp_slo_url,
    idpCertPem: raw.idp_cert_pem,
    nameIdFormat: raw.name_id_format,
    wantAssertionsSigned: raw.want_assertions_signed,
    wantResponseSigned: raw.want_response_signed,
    allowIdpInitiated: raw.allow_idp_initiated,
    emailAttribute: raw.email_attribute,
    firstNameAttribute: raw.first_name_attribute,
    lastNameAttribute: raw.last_name_attribute,
    allowSignup: raw.allow_signup,
    signupDomains: raw.signup_domains ?? [],
    signupRole: raw.signup_role,
    serviceProvider: {
      entityId: sp.entity_id,
      metadataUrl: sp.metadata_url,
      acsUrl: sp.acs_url,
      slsUrl: sp.sls_url,
      loginUrl: sp.login_url,
      testLoginUrl: sp.test_login_url,
    },
  };
}

export async function getSaml(token: string, orgId: string): Promise<SamlSettings> {
  return mapSaml(await apiFetch<RawSaml>(`${BASE}/${seg(orgId)}/saml`, { accessToken: token }));
}

export async function saveSaml(
  token: string,
  orgId: string,
  input: SamlInput,
): Promise<SamlSettings> {
  return mapSaml(
    await apiFetch<RawSaml>(`${BASE}/${seg(orgId)}/saml`, {
      accessToken: token,
      method: "PUT",
      body: {
        enabled: input.enabled,
        idp_entity_id: input.idpEntityId.trim(),
        idp_sso_url: input.idpSsoUrl.trim(),
        idp_slo_url: input.idpSloUrl.trim(),
        idp_cert_pem: input.idpCertPem.trim(),
        name_id_format: input.nameIdFormat,
        want_assertions_signed: input.wantAssertionsSigned,
        want_response_signed: input.wantResponseSigned,
        allow_idp_initiated: input.allowIdpInitiated,
        email_attribute: input.emailAttribute.trim(),
        first_name_attribute: input.firstNameAttribute.trim(),
        last_name_attribute: input.lastNameAttribute.trim(),
        allow_signup: input.allowSignup,
        signup_domains: input.signupDomains,
        signup_role: input.signupRole,
      },
    }),
  );
}

export async function deleteSaml(token: string, orgId: string): Promise<void> {
  await apiFetch<void>(`${BASE}/${seg(orgId)}/saml`, { accessToken: token, method: "DELETE" });
}

// ---- Embed -------------------------------------------------------------------------------

export interface EmbedSettings {
  configured: boolean;
  embedUrl: string;
  allowedOrigins: string[];
  tokenSignin: boolean;
  verifyUrl: string;
  verifyMethod: "GET" | "POST";
  timeoutSeconds: number;
  lowercaseUserId: boolean;
  userIdField: string;
  userIdTemplate: string;
  headerNames: string[];
  idTokenSignin: boolean;
}

export interface EmbedInput {
  allowedOrigins: string[];
  tokenSignin: boolean;
  verifyUrl: string;
  verifyMethod: "GET" | "POST";
  timeoutSeconds: number;
  lowercaseUserId: boolean;
  userIdField: string;
  userIdTemplate: string;
  /** undefined keeps the saved headers; {} removes them. */
  headers?: Record<string, string>;
  idTokenSignin: boolean;
}

type RawEmbed = {
  configured: boolean;
  embed_url: string;
  allowed_origins: string[];
  token_signin: boolean;
  verify_url: string;
  verify_method: "GET" | "POST";
  timeout_seconds: number;
  lowercase_user_id: boolean;
  user_id_field: string;
  user_id_template: string;
  header_names: string[];
  id_token_signin: boolean;
};

function mapEmbed(raw: RawEmbed): EmbedSettings {
  return {
    configured: raw.configured,
    embedUrl: raw.embed_url,
    allowedOrigins: raw.allowed_origins ?? [],
    tokenSignin: raw.token_signin,
    verifyUrl: raw.verify_url,
    verifyMethod: raw.verify_method,
    timeoutSeconds: raw.timeout_seconds,
    lowercaseUserId: raw.lowercase_user_id,
    userIdField: raw.user_id_field,
    userIdTemplate: raw.user_id_template,
    headerNames: raw.header_names ?? [],
    idTokenSignin: raw.id_token_signin,
  };
}

export async function getEmbed(token: string, orgId: string): Promise<EmbedSettings> {
  return mapEmbed(await apiFetch<RawEmbed>(`${BASE}/${seg(orgId)}/embed`, { accessToken: token }));
}

export async function saveEmbed(
  token: string,
  orgId: string,
  input: EmbedInput,
): Promise<EmbedSettings> {
  return mapEmbed(
    await apiFetch<RawEmbed>(`${BASE}/${seg(orgId)}/embed`, {
      accessToken: token,
      method: "PUT",
      body: {
        allowed_origins: input.allowedOrigins,
        token_signin: input.tokenSignin,
        verify_url: input.verifyUrl.trim(),
        verify_method: input.verifyMethod,
        timeout_seconds: input.timeoutSeconds,
        lowercase_user_id: input.lowercaseUserId,
        user_id_field: input.userIdField.trim(),
        user_id_template: input.userIdTemplate.trim(),
        headers: input.headers === undefined ? null : input.headers,
        id_token_signin: input.idTokenSignin,
      },
    }),
  );
}

export async function deleteEmbed(token: string, orgId: string): Promise<void> {
  await apiFetch<void>(`${BASE}/${seg(orgId)}/embed`, { accessToken: token, method: "DELETE" });
}

/** Origins one per line (or comma separated); trailing slashes dropped. */
export function parseOrigins(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,]+/)) {
    const origin = part.trim().replace(/\/+$/, "");
    if (origin) seen.add(origin);
  }
  return [...seen];
}

// ---- LLMs --------------------------------------------------------------------------------

export interface OrgLlm {
  id: string;
  nickname: string;
  provider: string;
  modelName: string;
  hasKey: boolean;
  active: boolean;
  isDefault: boolean;
}

type RawLlm = {
  id: string;
  nickname: string;
  provider: string;
  model_name: string;
  has_key: boolean;
  active: boolean;
  is_default: boolean;
};

function mapLlm(raw: RawLlm): OrgLlm {
  return {
    id: raw.id,
    nickname: raw.nickname,
    provider: raw.provider,
    modelName: raw.model_name,
    hasKey: raw.has_key,
    active: raw.active,
    isDefault: raw.is_default,
  };
}

export async function listOrgLlms(token: string, orgId: string): Promise<OrgLlm[]> {
  return (await apiFetch<RawLlm[]>(`${BASE}/${seg(orgId)}/llms`, { accessToken: token })).map(
    mapLlm,
  );
}

export async function importLlms(
  token: string,
  orgId: string,
  sourceId: string,
  llmIds: string[],
): Promise<{ imported: OrgLlm[]; warnings: string[] }> {
  const raw = await apiFetch<{ imported: RawLlm[]; warnings: string[] }>(
    `${BASE}/${seg(orgId)}/import-llms`,
    { accessToken: token, method: "POST", body: { source_id: sourceId, llm_ids: llmIds } },
  );
  return { imported: raw.imported.map(mapLlm), warnings: raw.warnings };
}

// ---- Wings, teams and flows from another organization ------------------------------------

export type CatalogKind = "wing" | "team" | "workflow";

export interface CatalogItem {
  id: string;
  name: string;
  slug: string;
  kind: CatalogKind;
  status: string;
}

export async function listCatalog(token: string, orgId: string): Promise<CatalogItem[]> {
  return apiFetch<CatalogItem[]>(`/admin/platform/tenants/${seg(orgId)}/catalog`, {
    accessToken: token,
  });
}

export interface ImportCounts {
  counts: Record<string, number>;
  warnings: string[];
}

export async function importResources(
  token: string,
  input: { sourceId: string; destinationId: string; items: CatalogItem[] },
): Promise<ImportCounts> {
  const ids = (kind: CatalogKind) =>
    input.items.filter((item) => item.kind === kind).map((item) => item.id);
  const raw = await apiFetch<ImportCounts>("/admin/platform/tenants/import", {
    accessToken: token,
    method: "POST",
    body: {
      source_tenant_id: input.sourceId,
      destination_tenant_id: input.destinationId,
      wing_ids: ids("wing"),
      team_ids: ids("team"),
      workflow_ids: ids("workflow"),
    },
  });
  return { counts: raw.counts, warnings: raw.warnings };
}

// ---- Bulk upload of people ---------------------------------------------------------------

export interface BulkRow {
  email: string;
  displayName: string;
  department: string;
  designation: string;
  role: string;
  wings: string[];
  sendEmail: boolean;
}

export interface BulkResult {
  row: number;
  email: string;
  ok: boolean;
  detail: string;
  signInUrl: string | null;
}

export const BULK_MAX_ROWS = 200;
export const BULK_TEMPLATE =
  "username,email,department,designation,permissions,wings,send_email\n" +
  "Ada Lovelace,ada@example.com,Sales,Team lead,user,Sales Desk,true\n";

/** One CSV line into cells: quotes, doubled quotes and commas inside quotes. */
function cells(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current.trim());
  return out;
}

const HEADER_ALIASES: Record<string, keyof BulkRow> = {
  email: "email",
  username: "displayName",
  name: "displayName",
  display_name: "displayName",
  department: "department",
  designation: "designation",
  permissions: "role",
  role: "role",
  wings: "wings",
  persona_ids: "wings",
  send_email: "sendEmail",
};

/** Rows of a CSV with a header line. Wings are separated by ";" or "|". */
export function parseBulkCsv(text: string): { rows: BulkRow[]; problem: string | null } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return { rows: [], problem: "Add a header line and at least one person." };
  const header = cells(lines[0]).map((cell) => HEADER_ALIASES[cell.toLowerCase()] ?? null);
  if (!header.includes("email")) return { rows: [], problem: "The header needs an email column." };
  if (lines.length - 1 > BULK_MAX_ROWS) {
    return { rows: [], problem: `Up to ${BULK_MAX_ROWS} people at a time.` };
  }
  const rows = lines.slice(1).map((line) => {
    const row: BulkRow = {
      email: "",
      displayName: "",
      department: "",
      designation: "",
      role: "user",
      wings: [],
      sendEmail: true,
    };
    cells(line).forEach((value, index) => {
      const key = header[index];
      if (!key) return;
      if (key === "wings") {
        row.wings = value.split(/[;|]/).map((item) => item.trim()).filter(Boolean);
      } else if (key === "sendEmail") {
        row.sendEmail = !/^(false|no|0|n)$/i.test(value);
      } else if (key === "role") {
        row.role = value || "user";
      } else {
        row[key] = value;
      }
    });
    return row;
  });
  return { rows, problem: null };
}

export async function bulkAddPeople(
  orgAccessToken: string,
  rows: BulkRow[],
): Promise<{ created: number; failed: number; results: BulkResult[] }> {
  const raw = await apiFetch<{
    created: number;
    failed: number;
    results: Array<{
      row: number;
      email: string;
      ok: boolean;
      detail: string;
      sign_in_url: string | null;
    }>;
  }>("/admin/users/bulk", {
    accessToken: orgAccessToken,
    method: "POST",
    body: {
      rows: rows.map((row) => ({
        email: row.email,
        display_name: row.displayName,
        department: row.department,
        designation: row.designation,
        role: row.role,
        wings: row.wings,
        send_email: row.sendEmail,
      })),
    },
  });
  return {
    created: raw.created,
    failed: raw.failed,
    results: raw.results.map((item) => ({
      row: item.row,
      email: item.email,
      ok: item.ok,
      detail: item.detail,
      signInUrl: item.sign_in_url,
    })),
  };
}

// ---- Sign-in page: single sign-on for one organization -----------------------------------

export async function ssoOptions(org: string): Promise<{ oidc: boolean; saml: boolean }> {
  return apiFetch<{ oidc: boolean; saml: boolean }>(
    `/auth/sso/options?org=${seg(org.trim().toLowerCase())}`,
    { accessToken: "public" },
  );
}

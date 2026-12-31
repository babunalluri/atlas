/**
 * Calls to the Atlas API as a given person, and to the E2E test endpoints.
 */
import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";

import { ACCOUNTS, PASSWORD, type RoleKey } from "./accounts";
import { API_URL } from "./env";

export type OutboxEntry = {
  id: number;
  at: number;
  service: string;
  host: string;
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: boolean;
  headers: Record<string, string>;
  body: unknown;
  status: number;
  note: string;
};

/** A queued model answer. With `when`, only a message containing that text gets it,
 * so tests running side by side don't take each other's answers. */
export type ModelAnswer = ({ text: string } | { tool: string; arguments?: Record<string, unknown> }) & {
  when?: string;
};

async function json<T>(response: APIResponse, expected: number | number[]): Promise<T> {
  const statuses = Array.isArray(expected) ? expected : [expected];
  if (!statuses.includes(response.status())) {
    throw new Error(
      `${response.url()} answered ${response.status()}, expected ${statuses.join("/")}: ${await response.text()}`,
    );
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** The API as one signed-in person (bearer token), or anonymous. */
export class Api {
  constructor(
    readonly request: APIRequestContext,
    readonly token: string | null = null,
  ) {}

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}`, ...extra } : extra;
  }

  async raw(method: string, path: string, options: { data?: unknown; headers?: Record<string, string>; multipart?: Record<string, unknown> } = {}): Promise<APIResponse> {
    return this.request.fetch(`${API_URL}${path}`, {
      method,
      headers: this.headers(options.headers),
      data: options.data as never,
      multipart: options.multipart as never,
      failOnStatusCode: false,
    });
  }

  async get<T = unknown>(path: string, expected: number | number[] = 200): Promise<T> {
    return json<T>(await this.raw("GET", path), expected);
  }

  async post<T = unknown>(path: string, data?: unknown, expected: number | number[] = [200, 201]): Promise<T> {
    return json<T>(await this.raw("POST", path, { data }), expected);
  }

  async put<T = unknown>(path: string, data?: unknown, expected: number | number[] = 200): Promise<T> {
    return json<T>(await this.raw("PUT", path, { data }), expected);
  }

  async patch<T = unknown>(path: string, data?: unknown, expected: number | number[] = 200): Promise<T> {
    return json<T>(await this.raw("PATCH", path, { data }), expected);
  }

  async delete<T = unknown>(path: string, expected: number | number[] = [200, 204]): Promise<T> {
    return json<T>(await this.raw("DELETE", path), expected);
  }

  /** Expect the call to be refused with this status. */
  async refused(method: string, path: string, status: number, data?: unknown): Promise<void> {
    const response = await this.raw(method, path, { data });
    expect(response.status(), `${method} ${path}: ${await response.text()}`).toBe(status);
  }
}

/** A seeded account by its key, or any account by its email (all use the seeded password). */
export type Who = RoleKey | { email: string };

export function emailOf(who: Who): string {
  return typeof who === "string" ? ACCOUNTS[who].email : who.email;
}

/** Sign in with the real password check; the response is what /auth/login returns. */
export async function signInToken(request: APIRequestContext, who: Who): Promise<string> {
  const response = await request.post(`${API_URL}/e2e/sign-in`, {
    data: { email: emailOf(who), password: PASSWORD },
  });
  const body = await json<{ access_token: string }>(response, 200);
  return body.access_token;
}

export async function apiAs(request: APIRequestContext, who: Who): Promise<Api> {
  return new Api(request, await signInToken(request, who));
}

/** The test-only endpoints: outbox, scripted model, stand-in data. */
export class Standins {
  constructor(readonly request: APIRequestContext) {}

  async outbox(service?: string): Promise<OutboxEntry[]> {
    const query = service ? `?service=${encodeURIComponent(service)}` : "";
    return json<OutboxEntry[]>(await this.request.get(`${API_URL}/e2e/outbox${query}`), 200);
  }

  /** Wait until an outbox entry matches. */
  async waitFor(service: string, match: (entry: OutboxEntry) => boolean, timeout = 15_000): Promise<OutboxEntry> {
    let found: OutboxEntry | undefined;
    await expect
      .poll(async () => {
        found = (await this.outbox(service)).find(match);
        return Boolean(found);
      }, { timeout })
      .toBe(true);
    return found!;
  }

  /** A new person in a new organization with no workspace yet. */
  async newPerson(options: { platformAdmin?: boolean } = {}): Promise<{ email: string; org_id: string; tag: string }> {
    return json(
      await this.request.post(`${API_URL}/e2e/accounts/new`, { data: { platform_admin: Boolean(options.platformAdmin) } }),
      200,
    );
  }

  async queueModel(answers: ModelAnswer[]): Promise<void> {
    await json(await this.request.post(`${API_URL}/e2e/model/answers`, { data: { answers } }), 200);
  }

  async fixtures(values: Record<string, unknown>): Promise<void> {
    await json(await this.request.post(`${API_URL}/e2e/fixtures`, { data: values }), 200);
  }

  /** Move an API key's expiry into the past (the API only takes future dates). */
  async expireKey(tenantId: string, keyId: string): Promise<void> {
    const done = await json<{ expired: number }>(await this.request.post(`${API_URL}/e2e/api-keys/expire`, { data: { tenant_id: tenantId, key_id: keyId } }), 200);
    expect(done.expired).toBe(1);
  }

  /** Spend a workspace's credits (or, with a user id, that person's) to nothing (the "no credits left" paths). */
  async emptyCredits(tenantId: string, userId?: string): Promise<void> {
    const emptied = await json<{ emptied: number }>(
      await this.request.post(`${API_URL}/e2e/billing/empty`, { data: { tenant_id: tenantId, ...(userId ? { user_id: userId } : {}) } }),
      200,
    );
    expect(emptied.emptied).toBe(1);
  }
}

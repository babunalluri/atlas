/**
 * Knowledge bases (`/admin/knowledge`): document collections that agents and
 * teams search (RAG). Documents come from uploads, single web pages, whole-site
 * crawls, the document store and GitHub. Without an embedding credential they
 * are found by keywords; "Embed now" adds meaning search later.
 */

import { agentOsUrl, apiFetch, ApiError, summarizeApiErrorBody } from "@/lib/agentos/client";
import { unpackAccessContext } from "@/lib/auth/access-context";
import { devTenantHeaders } from "@/lib/auth/token";

export const NAME_RULE = /^[A-Za-z0-9_-]{3,100}$/;
export const MIN_DESCRIPTION = 10;
export const MAX_DESCRIPTION = 500;
export const MAX_FILES = 20;
export const MAX_CRAWL_PAGES = 500;
export const DEFAULT_CRAWL_PAGES = 50;
export const MAX_ATTACHED = 10;
export const DEFAULT_ACCEPT =
  ".pdf,.docx,.doc,.odt,.rtf,.csv,.json,.md,.markdown,.txt,.html,.htm";

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  config: Record<string, unknown>;
  created_at: string | null;
  updated_at: string | null;
  documents: number;
  ready: number;
  failed: number;
  processing: number;
  chunks: number;
  keyword_only_chunks: number;
  crawling: boolean;
}

export interface UsedBy {
  id: string;
  name: string;
  kind: "agent" | "team";
}

export type CrawlStatus =
  | "queued"
  | "running"
  | "stopping"
  | "completed"
  | "stopped"
  | "failed"
  | "interrupted";

export interface Crawl {
  id: string;
  start_url: string;
  status: CrawlStatus;
  max_pages: number;
  pages_fetched: number;
  pages_indexed: number;
  pages_unchanged: number;
  pages_failed: number;
  pages_skipped: number;
  last_url: string | null;
  error: string | null;
  failures: Array<{ url: string; error: string }>;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface KnowledgeBaseDetail extends KnowledgeBase {
  used_by: UsedBy[];
  crawls: Crawl[];
  embeddings_available: boolean;
  accept: string;
  max_upload_bytes: number;
}

export interface Source {
  id: string;
  knowledge_base_id: string;
  kind: string;
  uri: string;
  status: "queued" | "indexing" | "ready" | "failed" | string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface UploadResult {
  added: Source[];
  duplicates: Source[];
  failed: Array<{ filename: string; error: string }>;
}

export interface SearchHit {
  id: string;
  content: string;
  score: number;
  source_id: string;
  metadata: Record<string, unknown>;
}

// ---- pure helpers (tested) ------------------------------------------------------------------

/** What's wrong with a name/description pair, or null when the server will take it. */
export function baseProblem(input: { name: string; description: string }): string | null {
  const name = input.name.trim();
  if (!name) return "Give the knowledge base a name";
  if (!NAME_RULE.test(name)) {
    return "Names are 3–100 letters, numbers, dashes or underscores (no spaces)";
  }
  const description = input.description.trim();
  if (description.length < MIN_DESCRIPTION) {
    return `Describe what's in it (at least ${MIN_DESCRIPTION} characters)`;
  }
  if (description.length > MAX_DESCRIPTION) {
    return `The description is longer than ${MAX_DESCRIPTION} characters`;
  }
  return null;
}

/** A web address worth sending: http(s) with a host. The server does the real checks. */
export function urlProblem(value: string): string | null {
  const text = value.trim();
  if (!text) return "Enter a web address";
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return "That isn't a valid web address";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Only http:// and https:// addresses can be fetched";
  }
  return null;
}

export function clampPages(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CRAWL_PAGES;
  return Math.min(MAX_CRAWL_PAGES, Math.max(1, Math.round(value)));
}

export function isCrawlActive(crawl: Pick<Crawl, "status"> | null | undefined): boolean {
  return !!crawl && (crawl.status === "queued" || crawl.status === "running" || crawl.status === "stopping");
}

/** 0–100 progress of a crawl against its page limit. */
export function crawlProgress(crawl: Pick<Crawl, "status" | "pages_fetched" | "max_pages">): number {
  if (!isCrawlActive(crawl)) return 100;
  if (crawl.max_pages <= 0) return 0;
  return Math.min(99, Math.round((crawl.pages_fetched / crawl.max_pages) * 100));
}

export function crawlTone(status: CrawlStatus): "neutral" | "success" | "warning" | "danger" | "info" {
  if (status === "completed") return "success";
  if (status === "failed") return "danger";
  if (status === "stopped" || status === "interrupted") return "warning";
  return "info";
}

/** One word for a base's overall state on the list. */
export function baseStatus(
  base: Pick<KnowledgeBase, "documents" | "ready" | "failed" | "processing" | "crawling">,
): { label: string; tone: "neutral" | "success" | "warning" | "danger" | "info" } {
  if (base.crawling) return { label: "Crawling", tone: "info" };
  if (base.processing > 0) return { label: "Processing", tone: "info" };
  if (base.documents === 0) return { label: "Empty", tone: "neutral" };
  if (base.ready === 0) return { label: "Failed", tone: "danger" };
  if (base.failed > 0) return { label: "Some failed", tone: "warning" };
  return { label: "Ready", tone: "success" };
}

export function sourceName(source: Source): string {
  const meta = source.metadata;
  const title = typeof meta.title === "string" ? meta.title : "";
  const url = typeof meta.source_url === "string" ? meta.source_url : "";
  const file = typeof meta.filename === "string" ? meta.filename : "";
  if (source.kind === "web" || source.kind === "url") return title || url || file || source.uri;
  return file || title || source.uri;
}

export function sourceKindLabel(kind: string): string {
  return (
    { upload: "Upload", web: "Website", url: "Web page", s3: "Store", github: "GitHub" } as Record<
      string,
      string
    >
  )[kind] ?? kind;
}

export function sourceStatus(source: Source): string {
  if (source.status === "queued" || source.status === "indexing") return "processing";
  return source.status;
}

/** A link worth rendering: only http(s), never javascript: or data:. */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function matchedBy(hit: SearchHit): "meaning" | "keywords" {
  return hit.metadata.matched_by === "meaning" ? "meaning" : "keywords";
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

// ---- calls ----------------------------------------------------------------------------------

export function listKnowledgeBases(accessToken: string): Promise<KnowledgeBase[]> {
  return apiFetch<KnowledgeBase[]>("/admin/knowledge/bases", { accessToken });
}

export function getKnowledgeBase(accessToken: string, id: string): Promise<KnowledgeBaseDetail> {
  return apiFetch<KnowledgeBaseDetail>(`/admin/knowledge/bases/${id}`, { accessToken });
}

export function createKnowledgeBase(
  accessToken: string,
  input: { name: string; description: string },
): Promise<KnowledgeBase> {
  return apiFetch<KnowledgeBase>("/admin/knowledge/bases", {
    accessToken,
    method: "POST",
    body: { name: input.name.trim(), description: input.description.trim() },
  });
}

export function updateKnowledgeBase(
  accessToken: string,
  id: string,
  input: { name?: string; description?: string },
): Promise<KnowledgeBase> {
  return apiFetch<KnowledgeBase>(`/admin/knowledge/bases/${id}`, {
    accessToken,
    method: "PATCH",
    body: input,
  });
}

export function deleteKnowledgeBase(accessToken: string, id: string): Promise<void> {
  return apiFetch<void>(`/admin/knowledge/bases/${id}`, { accessToken, method: "DELETE" });
}

export function listSources(accessToken: string, id: string): Promise<Source[]> {
  return apiFetch<Source[]>(`/admin/knowledge/bases/${id}/sources`, { accessToken });
}

/** Several files in one request; each is accepted, a duplicate, or refused with a reason. */
export async function uploadDocuments(
  accessToken: string,
  id: string,
  files: File[],
): Promise<UploadResult> {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  // Same unpacking as apiFetch: packed platform-tenant tokens are not sent raw.
  const access = unpackAccessContext(accessToken);
  const path = `/admin/knowledge/bases/${id}/documents`;
  const response = await fetch(agentOsUrl(path), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access.token}`,
      ...(access.platformTenantId ? { "X-Platform-Tenant-ID": access.platformTenantId } : {}),
      ...devTenantHeaders(),
    },
    body: form,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = summarizeApiErrorBody(text, response.statusText);
    throw new ApiError(`API POST ${path} failed (${response.status}): ${detail}`, response.status, detail);
  }
  return (await response.json()) as UploadResult;
}

export function ingestUrl(accessToken: string, id: string, url: string): Promise<Source> {
  return apiFetch<Source>(`/admin/knowledge/bases/${id}/ingest/url`, {
    accessToken,
    method: "POST",
    body: { url: url.trim() },
  });
}

export function ingestStore(accessToken: string, id: string, uri: string): Promise<Source> {
  return apiFetch<Source>(`/admin/knowledge/bases/${id}/ingest/s3`, {
    accessToken,
    method: "POST",
    body: { uri: uri.trim() },
  });
}

export function ingestGithub(
  accessToken: string,
  id: string,
  input: { repo: string; path: string; ref: string },
): Promise<Source> {
  return apiFetch<Source>(`/admin/knowledge/bases/${id}/ingest/github`, {
    accessToken,
    method: "POST",
    body: { repo: input.repo.trim(), path: input.path.trim(), ref: input.ref.trim() || "main" },
  });
}

export function reindexSource(accessToken: string, sourceId: string): Promise<Source> {
  return apiFetch<Source>(`/admin/knowledge/sources/${sourceId}/reindex`, {
    accessToken,
    method: "POST",
  });
}

export function deleteSource(accessToken: string, sourceId: string): Promise<void> {
  return apiFetch<void>(`/admin/knowledge/sources/${sourceId}`, { accessToken, method: "DELETE" });
}

export function embedPending(
  accessToken: string,
  id: string,
): Promise<{ embedded: number; pending: number }> {
  return apiFetch(`/admin/knowledge/bases/${id}/embed`, { accessToken, method: "POST" });
}

export function startCrawl(
  accessToken: string,
  id: string,
  input: { url: string; max_pages: number },
): Promise<Crawl> {
  return apiFetch<Crawl>(`/admin/knowledge/bases/${id}/crawl`, {
    accessToken,
    method: "POST",
    body: { url: input.url.trim(), max_pages: clampPages(input.max_pages) },
  });
}

export function listCrawls(accessToken: string, id: string): Promise<Crawl[]> {
  return apiFetch<Crawl[]>(`/admin/knowledge/bases/${id}/crawls`, { accessToken });
}

export function stopCrawl(accessToken: string, crawlId: string): Promise<Crawl> {
  return apiFetch<Crawl>(`/admin/knowledge/crawls/${crawlId}/stop`, {
    accessToken,
    method: "POST",
  });
}

export function searchKnowledge(
  accessToken: string,
  id: string,
  query: string,
  topK = 6,
): Promise<SearchHit[]> {
  return apiFetch<SearchHit[]>(`/admin/knowledge/bases/${id}/search`, {
    accessToken,
    method: "POST",
    body: { query: query.trim(), top_k: topK },
  });
}

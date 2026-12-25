import { Link, useRouter } from "@/i18n/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AddDocuments, type AddOutcome } from "@/components/knowledge/AddDocuments";
import { CrawlPanel } from "@/components/knowledge/CrawlPanel";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import {
  ExternalLinkIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_DESCRIPTION,
  baseProblem,
  deleteKnowledgeBase,
  deleteSource,
  embedPending,
  getKnowledgeBase,
  isCrawlActive,
  listSources,
  matchedBy,
  plural,
  reindexSource,
  safeHttpUrl,
  searchKnowledge,
  sourceKindLabel,
  sourceName,
  sourceStatus,
  stopCrawl,
  updateKnowledgeBase,
  type Crawl,
  type KnowledgeBaseDetail,
  type SearchHit,
  type Source,
} from "@/lib/api/knowledge";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

const POLL_MS = 4000;
const SOURCES_MS = 12_000;
const PAGE = 50;
const ROW = "md:grid-cols-[minmax(0,2fr)_0.6fr_0.5fr_0.9fr_0.6fr_auto]";

function statusTone(status: string) {
  if (status === "ready") return "success" as const;
  if (status === "failed") return "danger" as const;
  if (status === "processing") return "info" as const;
  return "neutral" as const;
}

function longDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function KnowledgeEditor({
  initialBase,
  initialSources,
}: {
  initialBase: KnowledgeBaseDetail;
  initialSources: Source[];
}) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [base, setBase] = useState(initialBase);
  const [sources, setSources] = useState(initialSources);
  const [name, setName] = useState(initialBase.name);
  const [description, setDescription] = useState(initialBase.description);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "success" | "warning" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [crawl, setCrawl] = useState<Crawl | null>(initialBase.crawls[0] ?? null);
  const [crawlHidden, setCrawlHidden] = useState(!isCrawlActive(initialBase.crawls[0]));
  const [filter, setFilter] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [embedding, setEmbedding] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const lastIndexed = useRef(-1);

  const dirty = name.trim() !== base.name || description.trim() !== base.description;
  const crawlActive = isCrawlActive(crawl);
  const processing = sources.some((source) => sourceStatus(source) === "processing");

  const refresh = useCallback(
    async (withSources: boolean) => {
      const token = await getAccessToken();
      const detail = await getKnowledgeBase(token, base.id);
      setBase(detail);
      setCrawl((current) => detail.crawls[0] ?? current);
      if (withSources) setSources(await listSources(token, base.id));
      return detail;
    },
    [base.id, getAccessToken],
  );

  // While a crawl runs (or documents are being indexed), follow it. The summary is
  // polled; the document list is reloaded at most every SOURCES_MS while a crawl
  // adds pages, and once when it ends, to stay well inside the API rate limit.
  useEffect(() => {
    if (!crawlActive && !processing) return;
    let cancelled = false;
    let lastLoad = Date.now();
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const token = await getAccessToken();
          const detail = await getKnowledgeBase(token, base.id);
          if (cancelled) return;
          const latest = detail.crawls[0] ?? null;
          const indexed = latest ? latest.pages_indexed : -1;
          const finished = !isCrawlActive(latest);
          const changed = indexed !== lastIndexed.current || detail.processing > 0;
          // Load the list before showing the crawl as ended: that ends this effect,
          // and a list arriving after it would be dropped.
          let rows: Source[] | null = null;
          if (finished || (changed && Date.now() - lastLoad >= SOURCES_MS)) {
            lastIndexed.current = indexed;
            lastLoad = Date.now();
            rows = await listSources(token, base.id);
            if (cancelled) return;
          }
          setBase(detail);
          setCrawl(latest);
          if (rows) setSources(rows);
        } catch {
          // A missed poll (or a rate-limit answer) is fine; the next one tries again.
        }
      })();
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [base.id, crawlActive, getAccessToken, processing]);

  const filtered = useMemo(() => {
    const text = filter.trim().toLowerCase();
    if (!text) return sources;
    return sources.filter((source) =>
      [sourceName(source), String(source.metadata.source_url ?? ""), source.kind]
        .join(" ")
        .toLowerCase()
        .includes(text),
    );
  }, [filter, sources]);

  async function save() {
    const issue = baseProblem({ name, description });
    if (issue) {
      setError(issue);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updateKnowledgeBase(await getAccessToken(), base.id, {
        name: name.trim(),
        description: description.trim(),
      });
      setBase((current) => ({ ...current, ...updated }));
      setName(updated.name);
      setDescription(updated.description);
      setNotice({ text: "Saved", tone: "success" });
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't save"));
    } finally {
      setSaving(false);
    }
  }

  async function removeBase() {
    const users = base.used_by.length
      ? `\n\nStill attached to ${base.used_by.map((item) => item.name).join(", ")}: they stop finding these documents.`
      : "";
    if (
      !window.confirm(
        `Delete “${base.name}” with its ${plural(base.documents, "document")}? This cannot be undone.${users}`,
      )
    ) {
      return;
    }
    try {
      await deleteKnowledgeBase(await getAccessToken(), base.id);
      router.push("/admin/knowledge");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the knowledge base"));
    }
  }

  function added(outcome: AddOutcome) {
    setNotice({ text: outcome.message, tone: outcome.tone });
    setError(null);
    void refresh(true).catch(() => undefined);
  }

  function crawlStarted(started: Crawl) {
    lastIndexed.current = -1;
    setCrawl(started);
    setCrawlHidden(false);
    setNotice(null);
  }

  async function stop() {
    if (!crawl) return;
    try {
      setCrawl(await stopCrawl(await getAccessToken(), crawl.id));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't stop the crawl"));
    }
  }

  async function reindex(source: Source) {
    setBusyRow(source.id);
    setError(null);
    try {
      const updated = await reindexSource(await getAccessToken(), source.id);
      setSources((current) => current.map((item) => (item.id === source.id ? updated : item)));
      void refresh(false).catch(() => undefined);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't reindex"));
    } finally {
      setBusyRow(null);
    }
  }

  async function removeSource(source: Source) {
    if (!window.confirm(`Remove “${sourceName(source)}” from this knowledge base?`)) return;
    setBusyRow(source.id);
    setError(null);
    try {
      await deleteSource(await getAccessToken(), source.id);
      setSources((current) => current.filter((item) => item.id !== source.id));
      void refresh(false).catch(() => undefined);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't remove the document"));
    } finally {
      setBusyRow(null);
    }
  }

  async function embed() {
    setEmbedding(true);
    setError(null);
    try {
      const result = await embedPending(await getAccessToken(), base.id);
      setNotice({
        text: result.pending
          ? `Embedded ${plural(result.embedded, "passage")}; ${result.pending} still to go — run it again`
          : `Embedded ${plural(result.embedded, "passage")}: these documents are now found by meaning`,
        tone: "success",
      });
      await refresh(true);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't embed"));
    } finally {
      setEmbedding(false);
    }
  }

  async function search() {
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    try {
      setHits(await searchKnowledge(await getAccessToken(), base.id, query));
    } catch (reason) {
      setError(formatApiError(reason, "Search failed"));
    } finally {
      setSearching(false);
    }
  }

  const sourceById = useMemo(() => new Map(sources.map((item) => [item.id, item])), [sources]);

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-slate-muted">
            <Link href="/admin/knowledge" className="hover:text-ink">
              Knowledge Bases
            </Link>
            <span className="mx-1.5">/</span>
            {base.name}
          </p>
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/knowledge" label="Back to knowledge bases" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {base.name}
            </h1>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            <Badge tone={base.ready ? "success" : "neutral"} uppercase={false}>
              {plural(base.documents, "document")}
            </Badge>
            <span>{plural(base.chunks, "passage")}</span>
            {base.failed ? <Badge tone="danger" uppercase={false}>{base.failed} failed</Badge> : null}
          </div>
        </div>
        <EditorActions>
          <Button variant="danger" size="sm" icon={<TrashIcon />} onClick={() => void removeBase()}>
            Delete
          </Button>
          <Button
            variant="accent"
            size="sm"
            icon={<SaveIcon />}
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        </EditorActions>
      </header>

      {notice ? (
        <p
          className={
            notice.tone === "success"
              ? "rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm"
              : "rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-sm"
          }
          role="status"
        >
          {notice.text}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-3">
          <div>
            <Label htmlFor="kb-edit-name" hint="Letters, numbers, - and _">
              Name
            </Label>
            <Input id="kb-edit-name" value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div>
            <Label htmlFor="kb-edit-description" hint={`${description.trim().length}/${MAX_DESCRIPTION}`}>
              Description
            </Label>
            <Textarea
              id="kb-edit-description"
              rows={3}
              maxLength={MAX_DESCRIPTION}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          <p className="text-xs text-slate-muted">
            Created {longDate(base.created_at)} · Updated {longDate(base.updated_at)}
          </p>
        </section>

        <section className="rounded-xl border border-line bg-raised/40 p-3">
          <h2 className="text-sm font-semibold">Used by</h2>
          {base.used_by.length ? (
            <ul className="mt-2 space-y-1">
              {base.used_by.map((item) => (
                <li key={item.id} className="flex items-center gap-2 text-sm">
                  <Badge tone="neutral">{item.kind}</Badge>
                  <Link
                    href={item.kind === "agent" ? `/admin/agents/${item.id}` : `/admin/teams/${item.id}`}
                    className="truncate hover:underline"
                  >
                    {item.name}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-slate-muted">
              No agent or team searches this yet. Attach it under an agent's or team's Knowledge
              setting.
            </p>
          )}
        </section>
      </div>

      {base.keyword_only_chunks > 0 ? (
        <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-raised/40 p-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">
              {plural(base.keyword_only_chunks, "passage")} can only be found by keywords
            </p>
            <p className="text-xs text-slate-muted">
              {base.embeddings_available
                ? "Embed them so questions worded differently still find them."
                : "Add an OpenAI credential (LLMs) to find documents by meaning, then embed them here."}
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!base.embeddings_available || embedding}
            onClick={() => void embed()}
          >
            {embedding ? "Embedding…" : "Embed now"}
          </Button>
        </section>
      ) : null}

      {crawl && !crawlHidden ? (
        <CrawlPanel crawl={crawl} onStop={stop} onDismiss={() => setCrawlHidden(true)} />
      ) : null}

      <AddDocuments
        baseId={base.id}
        accept={base.accept}
        maxUploadBytes={base.max_upload_bytes}
        crawlRunning={crawlActive}
        onAdded={added}
        onCrawlStarted={crawlStarted}
      />

      <section className="table-shell rounded-xl">
        <div className="grid gap-2 border-b border-line px-4 py-2.5 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center">
          <h2 className="text-sm font-semibold">Documents</h2>
          {sources.length > 8 ? (
            <Input
              value={filter}
              aria-label="Filter documents"
              placeholder="Filter by name or address…"
              onChange={(event) => {
                setFilter(event.target.value);
                setShown(PAGE);
              }}
            />
          ) : null}
        </div>
        <div className={`hidden gap-3 border-b border-line px-4 py-2 md:grid ${ROW}`}>
          <span className="th-label">Document</span>
          <span className="th-label">Source</span>
          <span className="th-label text-right">Passages</span>
          <span className="th-label">Status</span>
          <span className="th-label">Updated</span>
          <span className="th-label w-[11.5rem] text-right">Actions</span>
        </div>
        <ul>
          {filtered.slice(0, shown).map((source) => {
            const status = sourceStatus(source);
            const link = safeHttpUrl(source.metadata.source_url);
            const problem =
              typeof source.metadata.error_message === "string" ? source.metadata.error_message : null;
            return (
              <li
                key={source.id}
                className={`grid items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0 ${ROW}`}
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium" title={sourceName(source)}>
                    {sourceName(source)}
                  </p>
                  {link ? (
                    <a
                      href={link}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="mono-cell block truncate text-slate-muted hover:text-ink"
                    >
                      {link}
                    </a>
                  ) : null}
                  {problem ? <p className="text-xs text-rose">{problem}</p> : null}
                </div>
                <p className="text-xs text-slate-muted">{sourceKindLabel(source.kind)}</p>
                <p className="mono-cell text-sm md:text-right">
                  {Number(source.metadata.chunk_count ?? 0)}
                </p>
                <div className="flex flex-wrap gap-1">
                  <Badge dot live={status === "processing"} tone={statusTone(status)}>
                    {status}
                  </Badge>
                  {source.metadata.keyword_only ? (
                    <Badge tone="neutral" uppercase={false}>
                      keywords
                    </Badge>
                  ) : null}
                </div>
                <p className="mono-cell text-slate-muted">{formatRelative(source.updated_at)}</p>
                <div className="flex w-[11.5rem] justify-end gap-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<RefreshIcon />}
                    disabled={busyRow === source.id}
                    onClick={() => void reindex(source)}
                  >
                    Reindex
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<TrashIcon />}
                    aria-label={`Remove ${sourceName(source)}`}
                    disabled={busyRow === source.id}
                    onClick={() => void removeSource(source)}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
          {filtered.length === 0 ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {sources.length === 0
                ? "No documents yet: upload files or crawl a website above."
                : "No documents match this filter."}
            </li>
          ) : null}
        </ul>
        {filtered.length > shown ? (
          <div className="border-t border-line px-4 py-2 text-center">
            <Button size="sm" variant="ghost" onClick={() => setShown((value) => value + PAGE)}>
              Show more ({filtered.length - shown} left)
            </Button>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-line bg-raised/40 p-3">
        <h2 className="text-sm font-semibold">Test retrieval</h2>
        <p className="mb-2 text-xs text-slate-muted">
          See which passages an agent would be given for a question.
        </p>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          <Input
            value={query}
            aria-label="Question"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="How long do refunds take?"
            onKeyDown={(event) => {
              if (event.key === "Enter") void search();
            }}
          />
          <Button
            variant="secondary"
            icon={<SearchIcon />}
            disabled={!query.trim() || searching}
            onClick={() => void search()}
          >
            {searching ? "Searching…" : "Search"}
          </Button>
        </div>
        {hits !== null && hits.length === 0 ? (
          <FieldHint>Nothing matched. Try other words, or add documents that cover this.</FieldHint>
        ) : null}
        {hits?.length ? (
          <ol className="mt-2 max-h-96 space-y-1.5 overflow-y-auto">
            {hits.map((hit, index) => {
              const source = sourceById.get(hit.source_id);
              const link = safeHttpUrl(hit.metadata.source_url);
              return (
                <li key={hit.id} className="rounded-md border border-line px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-muted">
                    <span className="font-semibold text-teal">#{index + 1}</span>
                    <Badge tone={matchedBy(hit) === "meaning" ? "info" : "neutral"} uppercase={false}>
                      by {matchedBy(hit)}
                    </Badge>
                    <span className="truncate">
                      {source ? sourceName(source) : String(hit.metadata.filename ?? "")}
                    </span>
                    {link ? (
                      <a href={link} target="_blank" rel="noreferrer noopener" aria-label="Open page">
                        <ExternalLinkIcon />
                      </a>
                    ) : null}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-sm">{hit.content}</p>
                </li>
              );
            })}
          </ol>
        ) : null}
      </section>
    </div>
  );
}

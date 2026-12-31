import { useEffect, useState } from "react";

import { ExampleEditor } from "@/components/training/ExampleEditor";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import { CheckIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  bulkDeleteExamples,
  deleteExample,
  embedExamples,
  embeddingLabel,
  listExamples,
  plural,
  setExamplesStatus,
  updateExample,
  type EmbeddingFilter,
  type ExampleStatus,
  type TrainingExample,
  type TrainingTarget,
} from "@/lib/api/training";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const PAGE = 50;

/** Every example: filter, review, embed, edit, add and delete. */
export function ExamplesTab({
  targets,
  embeddingsAvailable,
  reloads = 0,
  onChanged,
}: {
  targets: TrainingTarget[];
  embeddingsAvailable: boolean;
  /** Changes when the page is refreshed: load the list again. */
  reloads?: number;
  onChanged: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [target, setTarget] = useState("");
  const [status, setStatus] = useState<ExampleStatus | "">("");
  const [embedding, setEmbedding] = useState<EmbeddingFilter>("all");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<TrainingExample[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [editing, setEditing] = useState<TrainingExample | "new" | null>(null);
  const [version, setVersion] = useState(0);

  // Typing settles before a search is sent.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(q);
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const [targetType, targetId] = target ? target.split(":") : ["", ""];
    void (async () => {
      try {
        const page = await listExamples(await getAccessToken(), {
          target_type: (targetType || "") as "agent" | "team" | "",
          target_id: targetId || undefined,
          status,
          embedding,
          q: query.trim() || undefined,
          limit: PAGE,
          offset,
        });
        if (cancelled) return;
        setRows(page.items);
        setTotal(page.total);
        setSelected(new Set());
        setError(null);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load examples"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [target, status, embedding, query, offset, version, reloads, getAccessToken]);

  function reload(message?: string) {
    setVersion((value) => value + 1);
    setBanner(message ?? null);
    onChanged();
  }

  async function act(run: (token: string) => Promise<string | undefined>, failure: string) {
    setBusy(true);
    setError(null);
    setBanner(null);
    try {
      reload(await run(await getAccessToken()));
    } catch (reason) {
      setError(formatApiError(reason, failure));
    } finally {
      setBusy(false);
    }
  }

  const ids = [...selected];
  const allChecked = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const defaultTarget = target ? { target_type: target.split(":")[0] ?? "", target_id: target.split(":")[1] ?? "" } : null;

  return (
    <div className="space-y-3">
      <div className="grid items-center gap-2 md:grid-cols-[minmax(0,1fr)_150px_170px_minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_150px_170px_minmax(0,1fr)_auto]">
        <Select aria-label="Agent or team" value={target} onChange={(event) => {
          setTarget(event.target.value);
          setOffset(0);
        }}>
          <option value="">All agents and teams</option>
          {targets.map((item) => (
            <option key={`${item.target_type}:${item.target_id}`} value={`${item.target_type}:${item.target_id}`}>
              {item.name} ({item.target_type})
            </option>
          ))}
        </Select>
        <Select aria-label="Status" value={status} onChange={(event) => {
          setStatus(event.target.value as ExampleStatus | "");
          setOffset(0);
        }}>
          <option value="">Any status</option>
          <option value="draft">Drafts</option>
          <option value="approved">Approved</option>
        </Select>
        <Select aria-label="Embedding" value={embedding} onChange={(event) => {
          setEmbedding(event.target.value as EmbeddingFilter);
          setOffset(0);
        }}>
          <option value="all">Any embedding</option>
          <option value="generated">Embedded</option>
          <option value="pending">Not embedded</option>
        </Select>
        <Input
          aria-label="Search examples"
          placeholder="Search questions and answers"
          value={q}
          onChange={(event) => setQ(event.target.value)}
        />
        <div className="flex justify-end gap-2 md:col-span-4 xl:col-span-1">
          <Button
            variant="secondary"
            disabled={busy || !embeddingsAvailable}
            title={embeddingsAvailable ? undefined : "Add an OpenAI credential to make embeddings"}
            onClick={() =>
              void act(async (token) => {
                const result = await embedExamples(token);
                return result.generated
                  ? `Embedded ${plural(result.generated, "example")}${result.pending ? `; ${result.pending} still waiting` : ""}.`
                  : "Every example already has an embedding.";
              }, "Embeddings could not be made")
            }
          >
            Embed pending
          </Button>
          <Button icon={<PlusIcon />} disabled={targets.length === 0} onClick={() => setEditing("new")}>
            Add example
          </Button>
        </div>
      </div>

      {ids.length ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-teal/30 bg-teal/5 px-4 py-2 text-sm">
          <span className="font-medium">{plural(ids.length, "example")} selected</span>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void act(async (token) => {
                const { updated } = await setExamplesStatus(token, ids, "approved");
                return `Approved ${plural(updated, "example")}.`;
              }, "Could not approve")
            }
          >
            Approve
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !embeddingsAvailable}
            onClick={() =>
              void act(async (token) => `Embedded ${plural((await embedExamples(token, ids)).generated, "example")}.`, "Embeddings could not be made")
            }
          >
            Embed
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void act(async (token) => {
                const result = await bulkDeleteExamples(token, ids, true);
                return `Removed ${plural(result.embeddings_deleted ?? 0, "embedding")}; those examples are matched by keywords.`;
              }, "Could not remove embeddings")
            }
          >
            Remove embeddings
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Delete ${ids.length} examples?`)) return;
              void act(async (token) => `Deleted ${plural((await bulkDeleteExamples(token, ids)).deleted ?? 0, "example")}.`, "Delete failed");
            }}
          >
            Delete
          </Button>
          <button type="button" className="ml-auto text-xs text-slate-muted hover:text-ink" onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
        </div>
      ) : null}

      {banner ? (
        <p role="status" className="rounded-xl border border-teal/30 bg-teal/5 px-4 py-2 text-sm">
          {banner}
        </p>
      ) : null}
      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <section className={cn("table-shell rounded-xl", loading && "opacity-60")}>
        <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:grid md:grid-cols-[24px_1fr_160px_150px_70px_80px]">
          <input
            type="checkbox"
            aria-label="Select all on this page"
            className="size-4 accent-teal"
            checked={allChecked}
            onChange={(event) => setSelected(event.target.checked ? new Set(rows.map((row) => row.id)) : new Set())}
          />
          <span className="th-label">Example</span>
          <span className="th-label">Agent or team</span>
          <span className="th-label">Status</span>
          <span className="th-label">Used</span>
          <span />
        </div>
        {rows.length === 0 && !loading ? (
          <p className="px-4 py-10 text-center text-sm text-slate-muted">
            {total === 0 && !query && !status && !target && embedding === "all"
              ? "No examples yet. Analyse an activity, or add one by hand."
              : "No examples match these filters."}
          </p>
        ) : (
          <ul>
            {rows.map((row) => {
              const embed = embeddingLabel(row);
              const approved = row.status === "approved";
              return (
                <li
                  key={row.id}
                  className="grid items-start gap-3 border-b border-line/60 px-4 py-3 last:border-0 md:grid-cols-[24px_1fr_160px_150px_70px_80px]"
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${row.question.slice(0, 40)}`}
                    className="mt-1 size-4 accent-teal"
                    checked={selected.has(row.id)}
                    onChange={(event) => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(row.id);
                      else next.delete(row.id);
                      setSelected(next);
                    }}
                  />
                  <div className="min-w-0">
                    <p className="line-clamp-2 text-sm font-medium">{row.question}</p>
                    <p className="mt-0.5 line-clamp-2 text-xs text-slate-muted">{row.answer}</p>
                  </div>
                  <div className="min-w-0 text-xs">
                    <p className="truncate font-medium">{row.target_name ?? "Deleted"}</p>
                    <p className="text-slate-muted">{row.target_type}</p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={approved ? "success" : "warning"}>{approved ? "Approved" : "Draft"}</Badge>
                    <Badge tone={embed.tone} uppercase={false}>
                      {embed.label}
                    </Badge>
                  </div>
                  <div className="text-xs text-slate-muted">
                    <p className="tabular-nums text-ink">{row.use_count.toLocaleString()}</p>
                    {row.last_used_at ? <p>{formatRelative(row.last_used_at)}</p> : null}
                  </div>
                  <div className="flex justify-end gap-1">
                    {approved ? null : (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Approve"
                        disabled={busy}
                        onClick={() =>
                          void act(async (token) => {
                            await updateExample(token, row.id, { status: "approved" });
                            return undefined;
                          }, "Could not approve")
                        }
                      >
                        <CheckIcon />
                      </Button>
                    )}
                    <Button size="icon" variant="ghost" aria-label="Edit" disabled={busy} onClick={() => setEditing(row)}>
                      <PencilIcon />
                    </Button>
                    <Button
                      size="icon"
                      variant="danger"
                      aria-label="Delete"
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm("Delete this example?")) return;
                        void act(async (token) => {
                          await deleteExample(token, row.id);
                          return "Example deleted.";
                        }, "Delete failed");
                      }}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {total > PAGE ? (
        <div className="flex items-center justify-end gap-2 text-xs text-slate-muted">
          <span>
            {offset + 1}–{Math.min(offset + PAGE, total)} of {total.toLocaleString()}
          </span>
          <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)}>
            Previous
          </Button>
          <Button size="sm" variant="secondary" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      ) : null}

      {editing ? (
        <ExampleEditor
          example={editing === "new" ? null : editing}
          targets={targets}
          defaultTarget={defaultTarget}
          onClose={() => setEditing(null)}
          onSaved={() => {
            const created = editing === "new";
            setEditing(null);
            reload(created ? "Example added." : "Example saved.");
          }}
        />
      ) : null}
    </div>
  );
}

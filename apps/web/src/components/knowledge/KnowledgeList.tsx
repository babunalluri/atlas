import { Link } from "@/i18n/navigation";
import { useMemo, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  baseStatus,
  deleteKnowledgeBase,
  plural,
  type KnowledgeBase,
} from "@/lib/api/knowledge";
import { useAgentOsToken } from "@/lib/auth/token";

const COLUMNS = "md:grid-cols-[minmax(0,2.2fr)_0.7fr_0.8fr_0.8fr_auto]";

function shortDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function KnowledgeList({ bases: initial }: { bases: KnowledgeBase[] }) {
  const { getAccessToken } = useAgentOsToken();
  const [bases, setBases] = useState(initial);
  const [q, setQ] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    if (!query) return bases;
    return bases.filter(
      (base) =>
        base.name.toLowerCase().includes(query) ||
        base.description.toLowerCase().includes(query),
    );
  }, [bases, q]);

  async function remove(base: KnowledgeBase) {
    const what = base.documents
      ? `its ${plural(base.documents, "document")} and their search index`
      : "it";
    if (
      !window.confirm(
        `Delete “${base.name}” and ${what}? Agents and teams using it stop finding these documents. This cannot be undone.`,
      )
    ) {
      return;
    }
    setDeleting(base.id);
    setError(null);
    try {
      await deleteKnowledgeBase(await getAccessToken(), base.id);
      setBases((current) => current.filter((item) => item.id !== base.id));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the knowledge base"));
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">
            Knowledge Bases
          </h1>
          <p className="mt-0.5 text-sm text-slate-muted">
            Documents and websites your agents and teams look things up in before they answer.
          </p>
        </div>
        <Link href="/admin/knowledge/new" className={buttonClassName({ variant: "accent" })}>
          <PlusIcon />
          New knowledge base
        </Link>
      </header>
      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose">
          {error}
        </p>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="grid gap-2 border-b border-line px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
          <Input
            value={q}
            aria-label="Search knowledge bases"
            placeholder="Search by name or description…"
            onChange={(event) => setQ(event.target.value)}
          />
          <p className="text-xs text-slate-muted">
            {q.trim()
              ? `${filtered.length} of ${plural(bases.length, "knowledge base")}`
              : plural(bases.length, "knowledge base")}
          </p>
        </div>

        <div className={`hidden gap-3 border-b border-line px-4 py-2 md:grid ${COLUMNS}`}>
          <span className="th-label">Knowledge base</span>
          <span className="th-label text-right">Documents</span>
          <span className="th-label">Status</span>
          <span className="th-label">Created</span>
          <span className="th-label w-16 text-right">Actions</span>
        </div>
        <ul>
          {filtered.map((base) => {
            const status = baseStatus(base);
            return (
              <li
                key={base.id}
                className={`grid items-center gap-3 border-b border-line/60 px-4 py-2.5 transition last:border-0 hover:bg-mist/70 ${COLUMNS}`}
              >
                <Link href={`/admin/knowledge/${base.id}`} className="min-w-0">
                  <p className="truncate text-sm font-medium">{base.name}</p>
                  <p className="truncate text-xs text-slate-muted">
                    {base.description || "No description"}
                  </p>
                </Link>
                <p className="mono-cell text-sm md:text-right">
                  {base.documents.toLocaleString()}
                </p>
                <div className="flex flex-wrap gap-1">
                  <Badge dot live={status.tone === "info"} tone={status.tone}>
                    {status.label}
                  </Badge>
                  {base.keyword_only_chunks > 0 && base.chunks > 0 ? (
                    <Badge tone="neutral">Keywords only</Badge>
                  ) : null}
                </div>
                <p className="mono-cell text-slate-muted">{shortDate(base.created_at)}</p>
                <div className="flex w-16 items-center justify-end gap-0.5">
                  <Link
                    href={`/admin/knowledge/${base.id}`}
                    className={buttonClassName({ variant: "ghost", size: "icon" })}
                    aria-label={`Open ${base.name}`}
                    title="Open"
                  >
                    <PencilIcon />
                  </Link>
                  <Button
                    size="icon"
                    variant="danger"
                    aria-label={`Delete ${base.name}`}
                    title="Delete"
                    disabled={deleting === base.id}
                    onClick={() => void remove(base)}
                  >
                    {deleting === base.id ? "…" : <TrashIcon />}
                  </Button>
                </div>
              </li>
            );
          })}
          {filtered.length === 0 ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {bases.length === 0 ? (
                <>
                  No knowledge bases yet.{" "}
                  <Link href="/admin/knowledge/new" className="text-teal hover:underline">
                    Create the first one
                  </Link>{" "}
                  from files or a website.
                </>
              ) : (
                "No knowledge bases match this search."
              )}
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}

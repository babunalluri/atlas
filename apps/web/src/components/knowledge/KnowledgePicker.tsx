import { Link } from "@/i18n/navigation";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Field";
import { CloseIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_ATTACHED,
  baseStatus,
  listKnowledgeBases,
  plural,
  type KnowledgeBase,
} from "@/lib/api/knowledge";
import { useAgentOsToken } from "@/lib/auth/token";

/**
 * Choose which knowledge bases an agent or team searches before answering.
 * Loads the workspace's bases itself; ``value`` is a list of base ids.
 */
export function KnowledgePicker({
  id,
  value,
  onChange,
  description,
}: {
  id: string;
  value: string[];
  onChange: (ids: string[]) => void;
  description: string;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [bases, setBases] = useState<KnowledgeBase[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const found = await listKnowledgeBases(await getAccessToken());
        if (live) setBases(found);
      } catch (reason) {
        if (live) setError(formatApiError(reason, "Couldn't load knowledge bases"));
      }
    })();
    return () => {
      live = false;
    };
  }, [getAccessToken]);

  const byId = useMemo(() => new Map((bases ?? []).map((base) => [base.id, base])), [bases]);
  const choices = useMemo(() => {
    const text = q.trim().toLowerCase();
    return (bases ?? []).filter(
      (base) =>
        !value.includes(base.id) &&
        (!text ||
          base.name.toLowerCase().includes(text) ||
          base.description.toLowerCase().includes(text)),
    );
  }, [bases, q, value]);
  const full = value.length >= MAX_ATTACHED;

  return (
    <section className="rounded-xl border border-line bg-raised/40 p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Knowledge</h2>
        <Badge tone={value.length ? "info" : "neutral"} uppercase={false}>
          {value.length ? plural(value.length, "base") : "None"}
        </Badge>
      </div>
      <p className="mb-3 text-xs text-slate-muted">{description}</p>

      {value.length ? (
        <ul className="mb-3 space-y-1.5" aria-label="Attached knowledge bases">
          {value.map((baseId) => {
            const base = byId.get(baseId);
            return (
              <li
                key={baseId}
                className="flex items-center justify-between gap-2 rounded-md border border-line px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  {base ? (
                    <Link
                      href={`/admin/knowledge/${base.id}`}
                      className="block truncate text-sm font-medium hover:underline"
                    >
                      {base.name}
                    </Link>
                  ) : (
                    <p className="truncate text-sm text-slate-muted">
                      {bases ? "A deleted knowledge base" : "Loading…"}
                    </p>
                  )}
                  {base ? (
                    <p className="truncate text-xs text-slate-muted">
                      {plural(base.documents, "document")} · {baseStatus(base).label}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="rounded p-1 text-slate-muted hover:bg-mist hover:text-ink"
                  aria-label={`Detach ${base?.name ?? "knowledge base"}`}
                  onClick={() => onChange(value.filter((item) => item !== baseId))}
                >
                  <CloseIcon />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {bases && bases.length === 0 ? (
        <p className="text-sm text-slate-muted">
          No knowledge bases yet.{" "}
          <Link href="/admin/knowledge/new" className="text-teal hover:underline">
            Create one
          </Link>{" "}
          from files or a website.
        </p>
      ) : null}
      {bases && bases.length > value.length ? (
        full ? (
          <p className="text-xs text-slate-muted">
            {MAX_ATTACHED} is the most that can be attached.
          </p>
        ) : (
          <div>
            {bases.length - value.length > 6 ? (
              <Input
                id={id}
                value={q}
                aria-label="Find a knowledge base"
                placeholder="Find a knowledge base…"
                onChange={(event) => setQ(event.target.value)}
                className="mb-1.5"
              />
            ) : null}
            <ul className="max-h-48 space-y-1 overflow-y-auto" aria-label="Knowledge bases to attach">
              {choices.map((base) => (
                <li key={base.id}>
                  <button
                    type="button"
                    onClick={() => onChange([...value, base.id])}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-dashed border-line px-2.5 py-1.5 text-left hover:bg-mist"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm">{base.name}</span>
                      <span className="block truncate text-xs text-slate-muted">
                        {base.description}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-teal">Attach</span>
                  </button>
                </li>
              ))}
              {choices.length === 0 ? (
                <li className="text-xs text-slate-muted">No other knowledge base matches.</li>
              ) : null}
            </ul>
          </div>
        )
      ) : null}
    </section>
  );
}

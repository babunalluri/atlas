import { Link, useRouter } from "@/i18n/navigation";
import { useState } from "react";

import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { Input, Label, Textarea } from "@/components/ui/Field";
import { CheckIcon, CloseIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_FACT,
  MAX_FACTS,
  MAX_TEXT,
  addFact,
  deleteFact,
  deleteImpression,
  factProblem,
  textProblem,
  title,
  updateFact,
  updateImpression,
  type Fact,
  type ImpressionDetail as Detail,
} from "@/lib/api/impressions";
import { useAgentOsToken } from "@/lib/auth/token";

function when(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function ImpressionDetail({ initial }: { initial: Detail }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [row, setRow] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [impression, setImpression] = useState(initial.impression);
  const [feedback, setFeedback] = useState(initial.feedback);
  const [newFact, setNewFact] = useState("");
  const [editingFact, setEditingFact] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetHref =
    row.target_type === "agent" ? `/admin/agents/${row.target_id}` : `/admin/teams/${row.target_id}`;

  async function act(work: (token: string) => Promise<void>, failure: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work(await getAccessToken());
    } catch (reason) {
      setError(formatApiError(reason, failure));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    act(async (token) => {
      const issue = textProblem("The impression", impression) ?? textProblem("The feedback", feedback);
      if (issue) {
        setError(issue);
        return;
      }
      const updated = await updateImpression(token, row.id, { impression, feedback });
      setRow(updated);
      setImpression(updated.impression);
      setFeedback(updated.feedback);
      setEditing(false);
      setNotice("Saved");
    }, "Couldn't save");

  const remove = () => {
    if (!window.confirm(`Delete ${title(row)}? Its facts go too.`)) return;
    void act(async (token) => {
      await deleteImpression(token, row.id);
      router.push("/admin/impressions");
    }, "Couldn't delete");
  };

  const add = () =>
    act(async (token) => {
      const issue = factProblem(newFact, row.facts);
      if (issue) {
        setError(issue);
        return;
      }
      const fact = await addFact(token, row.id, newFact);
      setRow((current) => ({ ...current, facts: [fact, ...current.facts], facts_count: current.facts_count + 1 }));
      setNewFact("");
    }, "Couldn't add the fact");

  const saveFact = () =>
    act(async (token) => {
      if (!editingFact) return;
      const others = row.facts.filter((item) => item.id !== editingFact.id);
      const issue = factProblem(editingFact.text, others);
      if (issue) {
        setError(issue);
        return;
      }
      const fact = await updateFact(token, row.id, editingFact.id, editingFact.text);
      setRow((current) => ({
        ...current,
        facts: current.facts.map((item) => (item.id === fact.id ? fact : item)),
      }));
      setEditingFact(null);
    }, "Couldn't save the fact");

  const removeFact = (fact: Fact) => {
    if (!window.confirm(`Remove “${fact.fact}”?`)) return;
    void act(async (token) => {
      await deleteFact(token, row.id, fact.id);
      setRow((current) => ({
        ...current,
        facts: current.facts.filter((item) => item.id !== fact.id),
        facts_count: Math.max(0, current.facts_count - 1),
      }));
    }, "Couldn't remove the fact");
  };

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-slate-muted">
            <Link href="/admin/impressions" className="hover:text-ink">
              Impressions
            </Link>
            <span className="mx-1.5">/</span>
            {row.user_label}
          </p>
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/impressions" label="Back to impressions" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {title(row)}
            </h1>
          </div>
        </div>
        <EditorActions>
          <Button variant="danger" size="sm" icon={<TrashIcon />} disabled={busy} onClick={remove}>
            Delete
          </Button>
          {editing ? null : (
            <Button variant="accent" size="sm" icon={<PencilIcon />} onClick={() => setEditing(true)}>
              Edit impression
            </Button>
          )}
        </EditorActions>
      </header>

      {!row.impressions_on ? (
        <p className="rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-sm">
          Impressions are off for this {row.target_type}, so it neither learns nor uses this.{" "}
          <Link href={targetHref} className="underline">
            Turn them on in its settings
          </Link>
          .
        </p>
      ) : null}
      {notice ? (
        <p className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-3">
          <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
            <h2 className="text-sm font-semibold">Impression information</h2>
            {editing ? (
              <>
                <div>
                  <Label htmlFor="imp-edit-impression" hint={`${impression.trim().length}/${MAX_TEXT}`}>
                    User impression
                  </Label>
                  <Textarea
                    id="imp-edit-impression"
                    rows={4}
                    maxLength={MAX_TEXT}
                    value={impression}
                    onChange={(event) => setImpression(event.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="imp-edit-feedback" hint={`${feedback.trim().length}/${MAX_TEXT}`}>
                    Feedback
                  </Label>
                  <Textarea
                    id="imp-edit-feedback"
                    rows={3}
                    maxLength={MAX_TEXT}
                    value={feedback}
                    onChange={(event) => setFeedback(event.target.value)}
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setEditing(false);
                      setImpression(row.impression);
                      setFeedback(row.feedback);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button variant="accent" size="sm" disabled={busy} onClick={() => void save()}>
                    {busy ? "Saving…" : "Save"}
                  </Button>
                </div>
              </>
            ) : (
              <dl className="space-y-3 text-sm">
                <div>
                  <dt className="th-label">User impression</dt>
                  <dd className="mt-1 whitespace-pre-wrap">
                    {row.impression || <span className="text-slate-muted">Nothing yet</span>}
                  </dd>
                </div>
                <div>
                  <dt className="th-label">Feedback</dt>
                  <dd className="mt-1 whitespace-pre-wrap">
                    {row.feedback || <span className="text-slate-muted">Nothing yet</span>}
                  </dd>
                </div>
              </dl>
            )}
          </section>

          <section className="rounded-xl border border-line bg-raised/40 p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">User facts</h2>
              <span className="text-xs text-slate-muted">
                {row.facts.length} of {MAX_FACTS}
              </span>
            </div>
            <div className="mb-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <Input
                value={newFact}
                maxLength={MAX_FACT}
                aria-label="New fact"
                placeholder="Add a fact, e.g. Works night shifts"
                onChange={(event) => setNewFact(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void add();
                }}
              />
              <Button
                variant="secondary"
                icon={<PlusIcon />}
                disabled={busy || !newFact.trim() || row.facts.length >= MAX_FACTS}
                onClick={() => void add()}
              >
                Add fact
              </Button>
            </div>
            <ul className="space-y-1.5" aria-label="Facts">
              {row.facts.map((fact) => (
                <li key={fact.id} className="rounded-md border border-line px-3 py-2">
                  {editingFact?.id === fact.id ? (
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                      <Input
                        value={editingFact.text}
                        maxLength={MAX_FACT}
                        aria-label="Edit fact"
                        onChange={(event) => setEditingFact({ id: fact.id, text: event.target.value })}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void saveFact();
                          if (event.key === "Escape") setEditingFact(null);
                        }}
                      />
                      <div className="flex gap-1">
                        <Button size="icon" variant="ghost" aria-label="Save fact" onClick={() => void saveFact()}>
                          <CheckIcon />
                        </Button>
                        <Button size="icon" variant="ghost" aria-label="Cancel" onClick={() => setEditingFact(null)}>
                          <CloseIcon />
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm">{fact.fact}</p>
                        <p className="mt-0.5 text-xs text-slate-muted">
                          {fact.origin === "learned" ? "Learned" : "Added by an admin"} ·{" "}
                          {when(fact.updated_at)}
                          {fact.source_activity_id ? (
                            <>
                              {" · from "}
                              <Link
                                href={`/admin/activities/${fact.source_activity_id}`}
                                className="underline hover:text-ink"
                              >
                                {fact.source_activity_name ?? "a conversation"}
                              </Link>
                            </>
                          ) : null}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-0.5">
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Edit “${fact.fact}”`}
                          onClick={() => setEditingFact({ id: fact.id, text: fact.fact })}
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          size="icon"
                          variant="danger"
                          aria-label={`Remove “${fact.fact}”`}
                          onClick={() => removeFact(fact)}
                        >
                          <TrashIcon />
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
              {row.facts.length === 0 ? (
                <li className="rounded-md border border-dashed border-line px-3 py-4 text-center text-sm text-slate-muted">
                  No facts yet. They're learned from conversations, or add one above.
                </li>
              ) : null}
            </ul>
          </section>
        </div>

        <section className="h-fit rounded-xl border border-line bg-raised/40 p-4">
          <h2 className="text-sm font-semibold">Quick info</h2>
          <dl className="mt-2 space-y-2 text-sm">
            <Info label={row.target_type === "agent" ? "Agent" : "Team"}>
              <Link href={targetHref} className="hover:underline">
                {row.target_name ?? "Deleted"}
              </Link>
            </Info>
            <Info label="Person">{row.user_label}</Info>
            <Info label="Has impression">
              <Badge tone={row.impression ? "success" : "neutral"}>{row.impression ? "Yes" : "No"}</Badge>
            </Info>
            <Info label="Has feedback">
              <Badge tone={row.feedback ? "success" : "neutral"}>{row.feedback ? "Yes" : "No"}</Badge>
            </Info>
            <Info label="Last learned">{when(row.learned_at)}</Info>
            <Info label="Created">{when(row.created_at)}</Info>
            <Info label="Updated">{when(row.updated_at)}</Info>
            <Info label="Impression ID">
              <span className="mono-cell break-all">{row.id}</span>
            </Info>
            <Info label="Person ID">
              <span className="mono-cell break-all">{row.user_id}</span>
            </Info>
          </dl>
        </section>
      </div>
    </div>
  );
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-slate-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

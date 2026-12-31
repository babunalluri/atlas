import { Link, useRouter } from "@/i18n/navigation";
import { useState } from "react";

import { BackLink } from "@/components/ui/BackLink";
import { Button } from "@/components/ui/Button";
import { FieldHint, Label, Select, Textarea } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_TEXT,
  createImpression,
  parseTargetKey,
  targetKey,
  textProblem,
  type Person,
  type Target,
} from "@/lib/api/impressions";
import { useAgentOsToken } from "@/lib/auth/token";

export function ImpressionCreate({ targets, people }: { targets: Target[]; people: Person[] }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [target, setTarget] = useState("");
  const [person, setPerson] = useState("");
  const [impression, setImpression] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen = targets.find((item) => targetKey(item) === target);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseTargetKey(target);
    const issue = !parsed
      ? "Choose an agent or a team"
      : (textProblem("The impression", impression) ?? textProblem("The feedback", feedback));
    if (issue || !parsed) {
      setError(issue);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const made = await createImpression(await getAccessToken(), {
        ...parsed,
        user_id: person || null,
        impression,
        feedback,
      });
      router.push(`/admin/impressions/${made.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't create the impression"));
      setBusy(false);
    }
  }

  const agents = targets.filter((item) => item.target_type === "agent");
  const teams = targets.filter((item) => item.target_type === "team");

  return (
    <form className="mx-auto max-w-3xl space-y-4" onSubmit={(event) => void submit(event)}>
      <header>
        <p className="text-xs text-slate-muted">
          <Link href="/admin/impressions" className="hover:text-ink">
            Impressions
          </Link>
          <span className="mx-1.5">/</span>New
        </p>
        <div className="flex items-center gap-1.5">
          <BackLink href="/admin/impressions" label="Back to impressions" />
          <h1 className="font-display text-2xl font-semibold tracking-tight">New impression</h1>
        </div>
        <p className="mt-1 text-sm text-slate-muted">
          Write down what an agent or team should know about someone before it has met them.
        </p>
      </header>

      <section className="grid gap-3 rounded-xl border border-line bg-raised/40 p-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="imp-target">Agent or team</Label>
          <Select id="imp-target" value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">Choose…</option>
            {agents.length ? (
              <optgroup label="Agents">
                {agents.map((item) => (
                  <option key={targetKey(item)} value={targetKey(item)}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {teams.length ? (
              <optgroup label="Teams">
                {teams.map((item) => (
                  <option key={targetKey(item)} value={targetKey(item)}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
          {chosen && !chosen.impressions_on ? (
            <FieldHint>
              Impressions are off for {chosen.name}: it won't use this until they're turned on in
              its settings.
            </FieldHint>
          ) : null}
        </div>
        <div>
          <Label htmlFor="imp-person" hint="Optional">
            Person
          </Label>
          <Select id="imp-person" value={person} onChange={(event) => setPerson(event.target.value)}>
            <option value="">Me</option>
            {people.map((item) => (
              <option key={item.user_id} value={item.user_id}>
                {item.label}
                {item.email && item.email !== item.label ? ` (${item.email})` : ""}
              </option>
            ))}
          </Select>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <div>
          <Label htmlFor="imp-impression" hint={`${impression.trim().length}/${MAX_TEXT}`}>
            User impression
          </Label>
          <Textarea
            id="imp-impression"
            rows={4}
            value={impression}
            maxLength={MAX_TEXT}
            onChange={(event) => setImpression(event.target.value)}
            placeholder="Runs the Pune warehouse. Prefers short, direct answers with numbers."
          />
        </div>
        <div>
          <Label htmlFor="imp-feedback" hint={`${feedback.trim().length}/${MAX_TEXT}`}>
            Feedback
          </Label>
          <Textarea
            id="imp-feedback"
            rows={3}
            value={feedback}
            maxLength={MAX_TEXT}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder="Dislikes long bullet lists; wants the source of every figure."
          />
        </div>
      </section>

      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-2 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Link href="/admin/impressions" className="px-3 py-2 text-sm text-slate-muted hover:text-ink">
          Cancel
        </Link>
        <Button type="submit" variant="accent" disabled={busy}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </div>
    </form>
  );
}

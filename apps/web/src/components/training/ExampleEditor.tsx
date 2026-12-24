import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Label, Select, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_ANSWER,
  MAX_GUIDANCE,
  MAX_QUESTION,
  createExample,
  exampleProblem,
  updateExample,
  type ExampleStatus,
  type TrainingExample,
  type TrainingTarget,
} from "@/lib/api/training";
import { useAgentOsToken } from "@/lib/auth/token";

function targetKey(target: { target_type: string; target_id: string }) {
  return `${target.target_type}:${target.target_id}`;
}

/** Write an example by hand, or edit one (a draft from an analysis or an approved one). */
export function ExampleEditor({
  example,
  targets,
  defaultTarget,
  onClose,
  onSaved,
}: {
  example: TrainingExample | null;
  targets: TrainingTarget[];
  defaultTarget?: { target_type: string; target_id: string } | null;
  onClose: () => void;
  onSaved: (saved: TrainingExample) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [target, setTarget] = useState(
    example ? targetKey(example) : defaultTarget ? targetKey(defaultTarget) : targets[0] ? targetKey(targets[0]) : "",
  );
  const [question, setQuestion] = useState(example?.question ?? "");
  const [answer, setAnswer] = useState(example?.answer ?? "");
  const [guidance, setGuidance] = useState(example?.guidance ?? "");
  const [approve, setApprove] = useState(example ? example.status === "approved" : false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = exampleProblem({ question, answer, guidance }) ?? (example || target ? null : "Pick an agent or team");
  const questionChanged = example !== null && example.has_embedding && question.trim() !== example.question;

  async function save() {
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const status: ExampleStatus = approve ? "approved" : "draft";
    try {
      const token = await getAccessToken();
      const saved = example
        ? await updateExample(token, example.id, { question, answer, guidance, status })
        : await createExample(token, {
            target_type: target.split(":")[0] as "agent" | "team",
            target_id: target.split(":")[1] ?? "",
            question,
            answer,
            guidance,
            status,
          });
      onSaved(saved);
    } catch (reason) {
      setError(formatApiError(reason, "Could not save the example"));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={example ? "Edit example" : "Add an example"}
      subtitle={example?.target_name ?? null}
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-w-2xl"
    >
      <div className="space-y-4">
        {example ? null : (
          <div>
            <Label htmlFor="example-target">Agent or team</Label>
            <Select id="example-target" value={target} onChange={(event) => setTarget(event.target.value)}>
              {targets.map((item) => (
                <option key={targetKey(item)} value={targetKey(item)}>
                  {item.name} ({item.target_type === "agent" ? "agent" : "team"})
                </option>
              ))}
            </Select>
          </div>
        )}
        <div>
          <Label htmlFor="example-question" hint={`${question.length.toLocaleString()} / ${MAX_QUESTION.toLocaleString()}`}>
            Question
          </Label>
          <Textarea
            id="example-question"
            rows={2}
            maxLength={MAX_QUESTION}
            value={question}
            placeholder="A request someone could make again, e.g. How do I reset my password?"
            onChange={(event) => setQuestion(event.target.value)}
          />
          <FieldHint>
            {questionChanged
              ? "A new question needs a new embedding: until it has one, it's matched by keywords."
              : "Examples are found by how close their question is to the person's message."}
          </FieldHint>
        </div>
        <div>
          <Label htmlFor="example-answer" hint={`${answer.length.toLocaleString()} / ${MAX_ANSWER.toLocaleString()}`}>
            Good answer
          </Label>
          <Textarea
            id="example-answer"
            rows={6}
            maxLength={MAX_ANSWER}
            value={answer}
            placeholder="The reply the agent or team should give."
            onChange={(event) => setAnswer(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="example-guidance">Why (optional)</Label>
          <Textarea
            id="example-guidance"
            rows={2}
            maxLength={MAX_GUIDANCE}
            value={guidance}
            placeholder="Why this answer is right, or what to watch for."
            onChange={(event) => setGuidance(event.target.value)}
          />
        </div>
        <label className="flex items-start gap-2.5 rounded-lg border border-line bg-raised/40 px-3 py-2.5">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-teal"
            checked={approve}
            onChange={(event) => setApprove(event.target.checked)}
          />
          <span>
            <span className="block text-sm font-medium">Approved</span>
            <span className="block text-xs text-slate-muted">
              Only approved examples guide runs. Leave it as a draft to review later.
            </span>
          </span>
        </label>
        <FieldError message={error ?? undefined} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={busy || Boolean(problem)}>
            {busy ? "Saving…" : example ? "Save" : "Add example"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

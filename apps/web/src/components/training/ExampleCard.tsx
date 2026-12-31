import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CheckIcon, PencilIcon, TrashIcon } from "@/components/ui/icons";
import { embeddingLabel, plural, type TrainingExample } from "@/lib/api/training";

/** One example with its review actions (used under an analysis). */
export function ExampleCard({
  example,
  busy,
  onApprove,
  onEdit,
  onDelete,
}: {
  example: TrainingExample;
  busy: boolean;
  onApprove: (approved: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const embedding = embeddingLabel(example);
  const approved = example.status === "approved";
  return (
    <article className="rounded-xl border border-line bg-raised/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={approved ? "success" : "warning"}>{approved ? "Approved" : "Draft"}</Badge>
        <Badge tone={embedding.tone} uppercase={false}>
          {embedding.label}
        </Badge>
        {example.use_count > 0 ? (
          <span className="text-xs text-slate-muted">Guided {plural(example.use_count, "run")}</span>
        ) : null}
        <div className="ml-auto flex gap-1.5">
          <Button
            size="sm"
            variant={approved ? "secondary" : "primary"}
            icon={approved ? undefined : <CheckIcon />}
            disabled={busy}
            onClick={() => onApprove(!approved)}
          >
            {approved ? "Back to draft" : "Approve"}
          </Button>
          <Button size="icon" variant="ghost" aria-label="Edit example" disabled={busy} onClick={onEdit}>
            <PencilIcon />
          </Button>
          <Button size="icon" variant="danger" aria-label="Delete example" disabled={busy} onClick={onDelete}>
            <TrashIcon />
          </Button>
        </div>
      </div>
      <p className="mt-3 th-label">Question</p>
      <p className="mt-0.5 whitespace-pre-wrap text-sm font-medium">{example.question}</p>
      <p className="mt-3 th-label">Good answer</p>
      <p className="mt-0.5 whitespace-pre-wrap text-sm text-ink-soft">{example.answer}</p>
      {example.guidance ? (
        <>
          <p className="mt-3 th-label">Why</p>
          <p className="mt-0.5 whitespace-pre-wrap text-xs text-slate-muted">{example.guidance}</p>
        </>
      ) : null}
    </article>
  );
}

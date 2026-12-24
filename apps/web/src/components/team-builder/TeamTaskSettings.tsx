import { useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { TimezoneSelect } from "@/components/ui/TimezoneSelect";
import { formatApiError } from "@/lib/agentos/client";
import { rephraseText, type RephraseKind, type RephraseSubject } from "@/lib/api/team-tasks";
import type { SuggestiveAction, TeamMode, TeamSettings } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";

/* ---- text fields with "Rephrase with AI" and a full-screen editor ---------- */

export function AssistedTextField({
  id,
  label,
  hint,
  value,
  onChange,
  kind,
  modelId,
  rows = 4,
  placeholder,
  subject = "team",
  maxLength,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  kind: RephraseKind;
  modelId: string;
  rows?: number;
  placeholder?: string;
  /** Whose text this is: shapes the rewrite and the button's tooltip. */
  subject?: RephraseSubject;
  maxLength?: number;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [previous, setPrevious] = useState<string | null>(null);

  async function rephrase() {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await rephraseText(await getAccessToken(), value, kind, modelId, subject);
      setPrevious(value);
      onChange(next);
    } catch (reason) {
      setError(formatApiError(reason, "Rephrase failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <Label htmlFor={id} hint={hint}>
          {label}
        </Label>
        <div className="flex shrink-0 items-center gap-1">
          {previous !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                onChange(previous);
                setPrevious(null);
              }}
            >
              Undo
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy || !value.trim()}
            onClick={() => void rephrase()}
            title={`Rewrite this text more clearly with the ${subject}'s model`}
          >
            {busy ? "Rephrasing…" : "Rephrase with AI"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            icon={<PencilIcon />}
            onClick={() => setEditing(true)}
          >
            Open editor
          </Button>
        </div>
      </div>
      <Textarea
        id={id}
        value={value}
        rows={rows}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(event) => {
          setPrevious(null);
          onChange(event.target.value);
        }}
        className="min-h-0 font-mono text-[13px]"
      />
      <FieldError message={error ?? undefined} />
      {editing ? (
        <FullScreenTextEditor
          title={label}
          value={value}
          onCancel={() => setEditing(false)}
          onApply={(next) => {
            setPrevious(null);
            onChange(next);
            setEditing(false);
          }}
        />
      ) : null}
    </div>
  );
}

function FullScreenTextEditor({
  title,
  value,
  onCancel,
  onApply,
}: {
  title: string;
  value: string;
  onCancel: () => void;
  onApply: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const lines = Math.max(1, text.split("\n").length);
  return (
    <Modal
      title={title}
      onClose={onCancel}
      dismissOnBackdrop={false}
      actions={
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="accent" onClick={() => onApply(text)}>
            Apply
          </Button>
        </div>
      }
    >
      <div className="flex h-full min-h-0 overflow-hidden rounded-md border border-line bg-canvas font-mono text-[13px] leading-6">
        <pre
          aria-hidden
          className="select-none overflow-hidden border-r border-line bg-raised/60 px-2 py-2 text-right text-slate-muted"
        >
          {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
        </pre>
        <textarea
          aria-label={title}
          autoFocus
          spellCheck={false}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onScroll={(event) => {
            const gutter = event.currentTarget.previousElementSibling as HTMLElement | null;
            if (gutter) gutter.scrollTop = event.currentTarget.scrollTop;
          }}
          className="min-h-0 flex-1 resize-none bg-transparent px-3 py-2 text-ink outline-none"
        />
      </div>
    </Modal>
  );
}

/* ---- advanced settings -------------------------------------------------------- */

export function Switch({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className={
        disabled
          ? "flex cursor-not-allowed items-start gap-2.5 opacity-50"
          : "flex cursor-pointer items-start gap-2.5"
      }
    >
      <input
        id={id}
        type="checkbox"
        role="switch"
        className="mt-0.5 size-4 accent-teal"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        {hint ? <span className="block text-xs text-slate-muted">{hint}</span> : null}
      </span>
    </label>
  );
}

export function AdvancedSettings({
  settings,
  mode,
  onChange,
}: {
  settings: TeamSettings;
  mode: TeamMode;
  onChange: (settings: TeamSettings) => void;
}) {
  function set<K extends keyof TeamSettings>(key: K, value: TeamSettings[K]) {
    onChange({ ...settings, [key]: value });
  }
  return (
    <section className="rounded-xl border border-line bg-raised/40 p-4">
      <h2 className="mb-3 text-sm font-semibold">Advanced settings</h2>
      <div className="grid gap-4 md:grid-cols-2">
        <Switch
          id="team-planning"
          label="Planning"
          hint="Write a plan before doing the work."
          checked={settings.planning}
          onChange={(planning) =>
            onChange({
              ...settings,
              planning,
              requiresApproval: planning ? settings.requiresApproval : false,
            })
          }
        />
        <Switch
          id="team-approval"
          label="Plan needs approval"
          hint="The run pauses until someone approves the plan in Approvals."
          checked={settings.planning && settings.requiresApproval}
          disabled={!settings.planning}
          onChange={(value) => set("requiresApproval", value)}
        />
        <Switch
          id="team-time-context"
          label="Time context"
          hint="Add the current date and time to the instructions."
          checked={settings.timeContext}
          onChange={(value) => set("timeContext", value)}
        />
        {settings.timeContext ? (
          <TimezoneSelect
            id="team-timezone"
            value={settings.timezone}
            onChange={(value) => set("timezone", value)}
          />
        ) : (
          <div />
        )}
        <div>
          <Label htmlFor="team-tool-limit" hint="Blank means no limit">
            Tool call limit
          </Label>
          <Input
            id="team-tool-limit"
            type="number"
            min={1}
            max={200}
            value={settings.toolCallLimit ?? ""}
            placeholder="Default"
            onChange={(event) => {
              const raw = event.target.value;
              const parsed = Number.parseInt(raw, 10);
              set(
                "toolCallLimit",
                raw === "" || Number.isNaN(parsed) ? null : Math.min(200, Math.max(1, parsed)),
              );
            }}
          />
          <FieldHint>
            Caps the {mode === "lite" ? "model's" : "leader's"} tool calls per run. Member
            agents keep their own.
          </FieldHint>
        </div>
        <div className="space-y-4">
          <Switch
            id="team-debug"
            label="Debug logs"
            hint="Log full model requests, tool results and replies."
            checked={settings.debug}
            onChange={(value) => set("debug", value)}
          />
          <Switch
            id="team-hidden"
            label="Hidden"
            hint="Keep it out of people's lists. It still runs from the API, schedules and flows."
            checked={settings.hidden}
            onChange={(value) => set("hidden", value)}
          />
          <Switch
            id="team-impressions"
            label="Impressions"
            hint="Learn how each person likes to work, and use it in their later conversations."
            checked={settings.impressions}
            onChange={(value) => set("impressions", value)}
          />
          {mode === "lite" ? (
            <Switch
              id="team-tool-history"
              label="Include tool results in history"
              hint="Later turns see earlier tool calls and their results."
              checked={settings.includeToolResults}
              onChange={(value) => set("includeToolResults", value)}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}

/* ---- suggestive actions ------------------------------------------------------- */

const EMPTY_ACTION: SuggestiveAction = { label: "", description: "", prompt: "", active: true };

export function SuggestiveActionsSection({
  actions,
  onChange,
}: {
  actions: SuggestiveAction[];
  onChange: (actions: SuggestiveAction[]) => void;
}) {
  const [editing, setEditing] = useState<{ index: number | null; value: SuggestiveAction } | null>(
    null,
  );

  function save(value: SuggestiveAction) {
    if (!editing) return;
    if (editing.index === null) onChange([...actions, value]);
    else onChange(actions.map((action, i) => (i === editing.index ? value : action)));
    setEditing(null);
  }

  return (
    <section className="rounded-xl border border-line bg-raised/40 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Suggested prompts</h2>
          <p className="text-xs text-slate-muted">
            Shortcuts people can click when they open this team.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          icon={<PlusIcon />}
          disabled={actions.length >= 20}
          onClick={() => setEditing({ index: null, value: { ...EMPTY_ACTION } })}
        >
          Add
        </Button>
      </div>
      {actions.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-4 text-center text-sm text-slate-muted">
          None yet.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {actions.map((action, index) => (
            <li
              key={`${action.label}-${index}`}
              className="flex items-center gap-2 rounded-md border border-line bg-canvas/40 px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{action.label}</p>
                <p className="truncate text-xs text-slate-muted">{action.prompt}</p>
              </div>
              {!action.active ? <Badge tone="warning">off</Badge> : null}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={`Edit ${action.label}`}
                onClick={() => setEditing({ index, value: { ...action } })}
              >
                <PencilIcon />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="danger"
                aria-label={`Remove ${action.label}`}
                onClick={() => onChange(actions.filter((_, i) => i !== index))}
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <SuggestiveActionDialog
          initial={editing.value}
          isNew={editing.index === null}
          onCancel={() => setEditing(null)}
          onSave={save}
        />
      ) : null}
    </section>
  );
}

function SuggestiveActionDialog({
  initial,
  isNew,
  onCancel,
  onSave,
}: {
  initial: SuggestiveAction;
  isNew: boolean;
  onCancel: () => void;
  onSave: (value: SuggestiveAction) => void;
}) {
  const [value, setValue] = useState(initial);
  const valid = value.label.trim() && value.prompt.trim();
  return (
    <Modal
      title={isNew ? "New suggested prompt" : "Edit suggested prompt"}
      onClose={onCancel}
      className="h-auto max-w-lg"
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onSave({ ...value, label: value.label.trim() });
        }}
      >
        <div>
          <Label htmlFor="action-label" hint="The button text">
            Label
          </Label>
          <Input
            id="action-label"
            autoFocus
            required
            maxLength={80}
            value={value.label}
            onChange={(event) => setValue({ ...value, label: event.target.value })}
          />
        </div>
        <div>
          <Label htmlFor="action-description">Description</Label>
          <Input
            id="action-description"
            maxLength={300}
            value={value.description}
            onChange={(event) => setValue({ ...value, description: event.target.value })}
          />
        </div>
        <div>
          <Label htmlFor="action-prompt" hint="Sent as the message">
            Prompt
          </Label>
          <Textarea
            id="action-prompt"
            required
            maxLength={4000}
            rows={4}
            value={value.prompt}
            onChange={(event) => setValue({ ...value, prompt: event.target.value })}
          />
        </div>
        <Switch
          id="action-active"
          label="Active"
          hint="Shown to people"
          checked={value.active}
          onChange={(active) => setValue({ ...value, active })}
        />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={!valid}>
            {isNew ? "Add" : "Save"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

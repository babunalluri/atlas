import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { TimingFields } from "@/components/schedules/TimingFields";
import { Button } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { browserTimezone } from "@/components/ui/TimezoneSelect";
import { formatApiError } from "@/lib/agentos/client";
import {
  createSchedule,
  defaultTiming,
  listEligibleUsers,
  updateSchedule,
  type Audience,
  type EligibleUser,
  type Schedule,
  type ScheduleCatalog,
  type Timing,
} from "@/lib/api/schedules";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn } from "@/lib/utils";

const AUDIENCES: Array<{ value: Audience; label: string; hint: string }> = [
  {
    value: "self",
    label: "Run once",
    hint: "One run each time, as the schedule itself.",
  },
  {
    value: "users",
    label: "Selected users",
    hint: "One run for each person you pick, as that person.",
  },
  {
    value: "org",
    label: "Whole org",
    hint: "One run for everyone who holds the task (in the wing, if one is picked).",
  },
];

function targetKey(type: string, id: string) {
  return `${type}:${id}`;
}

/** Create or edit an org schedule. */
export function ScheduleEditor({
  catalog,
  schedule,
  initialWingId,
  onClose,
  onSaved,
}: {
  catalog: ScheduleCatalog;
  schedule: Schedule | null;
  initialWingId?: string | null;
  onClose: () => void;
  onSaved: (schedule: Schedule) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState(schedule?.name ?? "");
  const [wingId, setWingId] = useState<string>(schedule?.wing?.id ?? initialWingId ?? "");
  const [target, setTarget] = useState(
    schedule ? targetKey(schedule.target.type, schedule.target.id) : "",
  );
  const [audience, setAudience] = useState<Audience>(schedule?.audience ?? "self");
  const [userIds, setUserIds] = useState<string[]>(schedule?.audience_user_ids ?? []);
  const [timing, setTiming] = useState<Timing>(schedule?.timing ?? defaultTiming("daily"));
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTimezone());
  const [message, setMessage] = useState(schedule?.message ?? "");
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [eligible, setEligible] = useState<EligibleUser[] | null>(null);
  const [userQuery, setUserQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = useMemo(
    () =>
      catalog.targets.filter((item) => !wingId || (item.wing_ids ?? []).includes(wingId)),
    [catalog.targets, wingId],
  );
  const chosen = targets.find((item) => targetKey(item.target_type, item.target_id) === target);

  // The task list follows the wing; drop a task the new wing doesn't hold.
  useEffect(() => {
    if (target && !chosen) setTarget("");
  }, [chosen, target]);

  useEffect(() => {
    if (audience !== "users" || !chosen) {
      setEligible(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listEligibleUsers(await getAccessToken(), {
          target_type: chosen.target_type,
          target_id: chosen.target_id,
          wing_id: wingId || null,
        });
        if (cancelled) return;
        setEligible(rows);
        // Keep only picks who can still run the task.
        setUserIds((current) => current.filter((id) => rows.some((row) => row.user_id === id)));
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load users"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [audience, chosen, getAccessToken, wingId]);

  const shownUsers = (eligible ?? []).filter((user) => {
    const q = userQuery.trim().toLowerCase();
    return !q || `${user.name} ${user.email ?? ""}`.toLowerCase().includes(q);
  });

  async function save() {
    if (!name.trim() || !chosen || !message.trim()) {
      setError("Name, task and instructions are required.");
      return;
    }
    if (audience === "users" && userIds.length === 0) {
      setError("Pick at least one user.");
      return;
    }
    setSaving(true);
    setError(null);
    const body = {
      name: name.trim(),
      wing_id: wingId || null,
      target_type: chosen.target_type,
      target_id: chosen.target_id,
      audience,
      audience_user_ids: audience === "users" ? userIds : [],
      timing,
      timezone,
      message: message.trim(),
      enabled,
    };
    try {
      const token = await getAccessToken();
      const saved = schedule
        ? await updateSchedule(token, "admin", schedule.id, body)
        : await createSchedule(token, "admin", body);
      onSaved(saved);
    } catch (reason) {
      setError(formatApiError(reason, "Could not save the schedule"));
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <Modal
      title={schedule ? "Edit schedule" : "New schedule"}
      subtitle="Run a team or flow on a timer."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-h-[92vh] max-w-2xl"
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <div>
          <Label htmlFor="schedule-name">Schedule name</Label>
          <Input
            id="schedule-name"
            value={name}
            maxLength={255}
            placeholder="Weekday collections digest"
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="schedule-wing" hint="Optional">
              Wing
            </Label>
            <Select
              id="schedule-wing"
              value={wingId}
              onChange={(event) => setWingId(event.target.value)}
            >
              <option value="">No wing (any team or flow)</option>
              {catalog.wings.map((wing) => (
                <option key={wing.id} value={wing.id}>
                  {wing.name}
                  {wing.status !== "active" ? ` (${wing.status})` : ""}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="schedule-task">Task</Label>
            <Select
              id="schedule-task"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">
                {targets.length ? "Pick a team or flow" : "No published teams or flows"}
              </option>
              {targets.map((item) => (
                <option
                  key={targetKey(item.target_type, item.target_id)}
                  value={targetKey(item.target_type, item.target_id)}
                >
                  {item.name} · {item.target_type === "team" ? "Team" : "Flow"}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <fieldset>
          <legend className="th-label mb-1.5">Audience</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {AUDIENCES.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={audience === option.value}
                onClick={() => setAudience(option.value)}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left transition",
                  audience === option.value
                    ? "border-teal bg-teal/[0.06]"
                    : "border-line hover:border-line-strong",
                )}
              >
                <span className="block text-sm font-medium">{option.label}</span>
                <span className="mt-0.5 block text-xs text-slate-muted">{option.hint}</span>
              </button>
            ))}
          </div>
          {audience !== "self" ? (
            <p className="mt-1.5 text-xs text-slate-muted">
              Runs for several people can repeat at most once an hour. Each run checks access
              again when it starts.
            </p>
          ) : null}
        </fieldset>

        {audience === "users" ? (
          <div className="rounded-lg border border-line">
            <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
              <Input
                aria-label="Search users"
                className="max-w-xs py-1.5"
                placeholder="Search users…"
                value={userQuery}
                onChange={(event) => setUserQuery(event.target.value)}
              />
              <span className="text-xs text-slate-muted">{userIds.length} selected</span>
            </div>
            <ul className="max-h-48 overflow-y-auto py-1">
              {!chosen ? (
                <li className="px-3 py-2 text-sm text-slate-muted">Pick a task first.</li>
              ) : eligible === null ? (
                <li className="px-3 py-2 text-sm text-slate-muted">Loading…</li>
              ) : shownUsers.length === 0 ? (
                <li className="px-3 py-2 text-sm text-slate-muted">
                  {eligible.length === 0
                    ? "Nobody holds this task yet. Assign it through a wing or the team's access list."
                    : "No users match."}
                </li>
              ) : (
                shownUsers.map((user) => (
                  <li key={user.user_id}>
                    <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-mist">
                      <input
                        type="checkbox"
                        checked={userIds.includes(user.user_id)}
                        onChange={(event) =>
                          setUserIds((current) =>
                            event.target.checked
                              ? [...current, user.user_id]
                              : current.filter((id) => id !== user.user_id),
                          )
                        }
                      />
                      <span className="truncate">{user.name}</span>
                      {user.email && user.email !== user.name ? (
                        <span className="truncate text-xs text-slate-muted">{user.email}</span>
                      ) : null}
                    </label>
                  </li>
                ))
              )}
            </ul>
          </div>
        ) : null}

        <TimingFields
          idPrefix="schedule"
          scope="admin"
          timing={timing}
          timezone={timezone}
          onTimingChange={setTiming}
          onTimezoneChange={setTimezone}
          allowCron
        />

        <div>
          <Label htmlFor="schedule-message" hint="Sent to the task each time it runs">
            Task instructions
          </Label>
          <Textarea
            id="schedule-message"
            className="min-h-24"
            value={message}
            maxLength={20000}
            placeholder="List accounts more than 30 days overdue and draft a reminder for each."
            onChange={(event) => setMessage(event.target.value)}
          />
        </div>

        {!schedule ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            Enable immediately
          </label>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-line px-5 py-3">
        <p className="min-w-0 text-sm text-rose" role="alert">
          {error}
        </p>
        <div className="flex shrink-0 gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="accent" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : schedule ? "Save changes" : "Create schedule"}
          </Button>
        </div>
      </div>
    </Modal>,
    document.body,
  );
}

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";

import { TimingFields, describeTiming } from "@/components/schedules/TimingFields";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";
import { PauseIcon, PencilIcon, PlayIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { browserTimezone } from "@/components/ui/TimezoneSelect";
import { formatApiError } from "@/lib/agentos/client";
import {
  createSchedule,
  defaultTiming,
  deleteSchedule,
  formatInZone,
  listMyScheduleTargets,
  listSchedules,
  runScheduleNow,
  runStatusTone,
  setScheduleEnabled,
  updateSchedule,
  type Schedule,
  type ScheduleTarget,
  type Timing,
} from "@/lib/api/schedules";
import { useAgentOsToken } from "@/lib/auth/token";

function key(target: { target_type: string; target_id: string }) {
  return `${target.target_type}:${target.target_id}`;
}

/** A member's own schedules: teams and flows they use, run as them on a timer. */
export function MySchedules() {
  const t = useTranslations("common.schedules");
  const { getAccessToken } = useAgentOsToken();
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [targets, setTargets] = useState<ScheduleTarget[]>([]);
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const token = await getAccessToken();
      const [mine, available] = await Promise.all([
        listSchedules(token, "me"),
        listMyScheduleTargets(token),
      ]);
      setSchedules(mine);
      setTargets(available);
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, t("loadFailed")));
    }
  }, [getAccessToken, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(schedule: Schedule, action: "toggle" | "run" | "delete") {
    if (action === "delete" && !window.confirm(t("confirmDelete", { name: schedule.name }))) {
      return;
    }
    setBusy(schedule.id);
    setError(null);
    setNotice(null);
    try {
      const token = await getAccessToken();
      if (action === "toggle") {
        const updated = await setScheduleEnabled(token, "me", schedule.id, !schedule.enabled);
        setSchedules((rows) => (rows ?? []).map((row) => (row.id === updated.id ? updated : row)));
      } else if (action === "run") {
        await runScheduleNow(token, "me", schedule.id);
        setNotice(t("queued"));
      } else {
        await deleteSchedule(token, "me", schedule.id);
        setSchedules((rows) => (rows ?? []).filter((row) => row.id !== schedule.id));
      }
    } catch (reason) {
      setError(formatApiError(reason, t("actionFailed")));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {notice ? <p className="text-sm text-teal">{notice}</p> : null}

      {schedules === null && !error ? (
        <p className="text-sm text-slate-muted">{t("loading")}</p>
      ) : null}

      {schedules && schedules.length === 0 && editing !== "new" ? (
        <p className="text-sm text-slate-muted">
          {targets.length ? t("empty") : t("noTargets")}
        </p>
      ) : null}

      {schedules && schedules.length > 0 ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {schedules.map((schedule) =>
            editing !== "new" && editing?.id === schedule.id ? (
              <li key={schedule.id} className="p-3">
                <MyScheduleForm
                  schedule={schedule}
                  targets={targets}
                  onCancel={() => setEditing(null)}
                  onSaved={(saved) => {
                    setEditing(null);
                    setSchedules((rows) =>
                      (rows ?? []).map((row) => (row.id === saved.id ? saved : row)),
                    );
                  }}
                />
              </li>
            ) : (
              <li key={schedule.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{schedule.name}</p>
                  <p className="truncate text-xs text-slate-muted">
                    {schedule.target.name} · {describeTiming(t, schedule.timing)}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-muted">
                    {schedule.enabled && schedule.next_run_at
                      ? t("next", { when: formatInZone(schedule.next_run_at, schedule.timezone) })
                      : t("paused")}
                    {schedule.last_status ? (
                      <>
                        {" · "}
                        <Badge tone={runStatusTone(schedule.last_status)}>
                          {t(`status.${schedule.last_status}`)}
                        </Badge>
                      </>
                    ) : null}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<PlayIcon />}
                    disabled={busy === schedule.id}
                    onClick={() => void act(schedule, "run")}
                  >
                    {t("runNow")}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={schedule.enabled ? t("pause") : t("resume")}
                    title={schedule.enabled ? t("pause") : t("resume")}
                    disabled={busy === schedule.id}
                    onClick={() => void act(schedule, "toggle")}
                  >
                    {schedule.enabled ? <PauseIcon /> : <PlayIcon />}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t("edit")}
                    title={t("edit")}
                    onClick={() => setEditing(schedule)}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    size="icon"
                    variant="danger"
                    aria-label={t("delete")}
                    title={t("delete")}
                    disabled={busy === schedule.id}
                    onClick={() => void act(schedule, "delete")}
                  >
                    <TrashIcon />
                  </Button>
                </div>
              </li>
            ),
          )}
        </ul>
      ) : null}

      {editing === "new" ? (
        <div className="rounded-lg border border-line p-3">
          <MyScheduleForm
            schedule={null}
            targets={targets}
            onCancel={() => setEditing(null)}
            onSaved={(saved) => {
              setEditing(null);
              setSchedules((rows) => [saved, ...(rows ?? [])]);
            }}
          />
        </div>
      ) : targets.length > 0 ? (
        <Button size="sm" variant="secondary" icon={<PlusIcon />} onClick={() => setEditing("new")}>
          {t("new")}
        </Button>
      ) : null}
    </div>
  );
}

function MyScheduleForm({
  schedule,
  targets,
  onCancel,
  onSaved,
}: {
  schedule: Schedule | null;
  targets: ScheduleTarget[];
  onCancel: () => void;
  onSaved: (schedule: Schedule) => void;
}) {
  const t = useTranslations("common.schedules");
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState(schedule?.name ?? "");
  const [target, setTarget] = useState(
    schedule
      ? key({ target_type: schedule.target.type, target_id: schedule.target.id })
      : targets[0]
        ? key(targets[0])
        : "",
  );
  const [timing, setTiming] = useState<Timing>(schedule?.timing ?? defaultTiming("daily"));
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTimezone());
  const [message, setMessage] = useState(schedule?.message ?? "");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idPrefix = schedule ? `my-schedule-${schedule.id}` : "my-schedule-new";
  const chosen = targets.find((item) => key(item) === target);

  async function save() {
    if (!name.trim() || !chosen || !message.trim()) {
      setError(t("required"));
      return;
    }
    setSaving(true);
    setError(null);
    const body = {
      name: name.trim(),
      target_type: chosen.target_type,
      target_id: chosen.target_id,
      timing,
      timezone,
      message: message.trim(),
    };
    try {
      const token = await getAccessToken();
      onSaved(
        schedule
          ? await updateSchedule(token, "me", schedule.id, body)
          : await createSchedule(token, "me", { ...body, enabled }),
      );
    } catch (reason) {
      setError(formatApiError(reason, t("saveFailed")));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor={`${idPrefix}-name`}>{t("name")}</Label>
          <Input
            id={`${idPrefix}-name`}
            value={name}
            maxLength={255}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor={`${idPrefix}-task`}>{t("task")}</Label>
          <Select
            id={`${idPrefix}-task`}
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          >
            {!chosen ? <option value="">{t("pickTask")}</option> : null}
            {targets.map((item) => (
              <option key={key(item)} value={key(item)}>
                {item.name}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <TimingFields
        idPrefix={idPrefix}
        scope="me"
        timing={timing}
        timezone={timezone}
        onTimingChange={setTiming}
        onTimezoneChange={setTimezone}
      />
      <div>
        <Label htmlFor={`${idPrefix}-message`}>{t("instructions")}</Label>
        <Textarea
          id={`${idPrefix}-message`}
          className="min-h-20"
          value={message}
          maxLength={20000}
          placeholder={t("instructionsPlaceholder")}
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
          {t("enable")}
        </label>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 text-sm text-rose" role="alert">
          {error}
        </p>
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="secondary" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button size="sm" variant="accent" disabled={saving} onClick={() => void save()}>
            {saving ? t("saving") : schedule ? t("save") : t("create")}
          </Button>
        </div>
      </div>
    </div>
  );
}

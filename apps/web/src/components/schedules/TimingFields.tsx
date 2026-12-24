import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";

import { Input, Label, Select } from "@/components/ui/Field";
import { TimezoneSelect } from "@/components/ui/TimezoneSelect";
import { formatApiError } from "@/lib/agentos/client";
import {
  WEEKDAYS,
  defaultTiming,
  formatInZone,
  previewTiming,
  type ScheduleScope,
  type Timing,
  type TimingKind,
  type TimingPreview,
} from "@/lib/api/schedules";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn } from "@/lib/utils";

const RECURRING: TimingKind[] = ["minutes", "hours", "daily", "weekly", "monthly"];

type Translate = ReturnType<typeof useTranslations<"common.schedules">>;

/** A timing in words, in the reader's language. */
export function describeTiming(t: Translate, timing: Timing): string {
  switch (timing.kind) {
    case "minutes":
      return t("everyMinutes", { count: timing.every ?? 0 });
    case "hours":
      return t("everyHours", { count: timing.every ?? 0 });
    case "daily":
      return t("dailyAt", { time: timing.time ?? "09:00" });
    case "weekly": {
      const days = timing.days ?? [];
      const names =
        days.join(",") === "0,1,2,3,4"
          ? t("weekdays")
          : days.map((day) => t(`day.${WEEKDAYS[day]}`)).join(", ");
      return t("weeklyAt", { days: names, time: timing.time ?? "09:00" });
    }
    case "monthly":
      return t("monthlyAt", { day: timing.day ?? 1, time: timing.time ?? "09:00" });
    case "once":
      return t("onceAt", { when: (timing.run_at ?? "").replace("T", " ") });
    case "cron":
      return t("cronLabel", { cron: timing.cron ?? "" });
  }
}

/**
 * Frequency, its inputs, the time zone, and the next few fire times as the
 * server works them out (so the preview can't drift from what will happen).
 */
export function TimingFields({
  idPrefix,
  scope,
  timing,
  timezone,
  onTimingChange,
  onTimezoneChange,
  allowCron = false,
}: {
  idPrefix: string;
  scope: ScheduleScope;
  timing: Timing;
  timezone: string;
  onTimingChange: (timing: Timing) => void;
  onTimezoneChange: (timezone: string) => void;
  allowCron?: boolean;
}) {
  const t = useTranslations("common.schedules");
  const { getAccessToken } = useAgentOsToken();
  const [preview, setPreview] = useState<TimingPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const oneTime = timing.kind === "once";
  const key = JSON.stringify(timing);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await previewTiming(await getAccessToken(), scope, timing, timezone);
          if (!cancelled) {
            setPreview(result);
            setPreviewError(null);
          }
        } catch (reason) {
          if (!cancelled) setPreviewError(formatApiError(reason, t("previewFailed")));
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `key` stands in for `timing`, which is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, timezone, scope, getAccessToken, t]);

  function setKind(kind: TimingKind) {
    onTimingChange(defaultTiming(kind, timing));
  }

  function toggleDay(day: number) {
    const days = new Set(timing.days ?? []);
    if (days.has(day)) days.delete(day);
    else days.add(day);
    onTimingChange({ ...timing, days: [...days].sort() });
  }

  const kinds = allowCron ? [...RECURRING, "cron" as const] : RECURRING;

  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label={t("timing")} className="flex gap-1 rounded-lg bg-fog/60 p-1">
        {[false, true].map((once) => (
          <button
            key={String(once)}
            type="button"
            role="radio"
            aria-checked={oneTime === once}
            onClick={() => setKind(once ? "once" : oneTime ? "daily" : timing.kind)}
            className={cn(
              "flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition",
              oneTime === once ? "bg-raised text-ink shadow-sm" : "text-slate-muted hover:text-ink",
            )}
          >
            {once ? t("oneTime") : t("recurring")}
          </button>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {oneTime ? (
          <div>
            <Label htmlFor={`${idPrefix}-run-at`}>{t("runAt")}</Label>
            <Input
              id={`${idPrefix}-run-at`}
              type="datetime-local"
              value={timing.run_at ?? ""}
              onChange={(event) => onTimingChange({ ...timing, run_at: event.target.value })}
            />
          </div>
        ) : (
          <div>
            <Label htmlFor={`${idPrefix}-kind`}>{t("frequency")}</Label>
            <Select
              id={`${idPrefix}-kind`}
              value={timing.kind}
              onChange={(event) => setKind(event.target.value as TimingKind)}
            >
              {kinds.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`kind.${kind}`)}
                </option>
              ))}
            </Select>
          </div>
        )}

        {timing.kind === "minutes" || timing.kind === "hours" ? (
          <div>
            <Label htmlFor={`${idPrefix}-every`}>
              {timing.kind === "minutes" ? t("everyMinutesField") : t("everyHoursField")}
            </Label>
            <Input
              id={`${idPrefix}-every`}
              type="number"
              min={timing.kind === "minutes" ? 5 : 1}
              value={timing.every ?? ""}
              onChange={(event) =>
                onTimingChange({ ...timing, every: Number(event.target.value) || undefined })
              }
            />
          </div>
        ) : null}

        {timing.kind === "daily" || timing.kind === "weekly" || timing.kind === "monthly" ? (
          <div>
            <Label htmlFor={`${idPrefix}-time`}>{t("time")}</Label>
            <Input
              id={`${idPrefix}-time`}
              type="time"
              value={timing.time ?? "09:00"}
              onChange={(event) => onTimingChange({ ...timing, time: event.target.value })}
            />
          </div>
        ) : null}

        {timing.kind === "monthly" ? (
          <div>
            <Label htmlFor={`${idPrefix}-day`} hint={t("dayOfMonthHint")}>
              {t("dayOfMonth")}
            </Label>
            <Input
              id={`${idPrefix}-day`}
              type="number"
              min={1}
              max={31}
              value={timing.day ?? 1}
              onChange={(event) =>
                onTimingChange({ ...timing, day: Number(event.target.value) || undefined })
              }
            />
          </div>
        ) : null}

        {timing.kind === "cron" ? (
          <div>
            <Label htmlFor={`${idPrefix}-cron`} hint={t("cronHint")}>
              {t("cron")}
            </Label>
            <Input
              id={`${idPrefix}-cron`}
              className="font-mono"
              value={timing.cron ?? ""}
              onChange={(event) => onTimingChange({ ...timing, cron: event.target.value })}
            />
          </div>
        ) : null}

        <TimezoneSelect
          id={`${idPrefix}-timezone`}
          label={t("timezone")}
          value={timezone}
          onChange={onTimezoneChange}
        />
      </div>

      {timing.kind === "weekly" ? (
        <fieldset>
          <legend className="th-label mb-1.5">{t("days")}</legend>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAYS.map((name, day) => {
              const on = timing.days?.includes(day) ?? false;
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleDay(day)}
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-xs font-medium transition",
                    on
                      ? "border-teal bg-teal/10 text-teal"
                      : "border-line text-slate-muted hover:text-ink",
                  )}
                >
                  {t(`day.${name}`)}
                </button>
              );
            })}
          </div>
        </fieldset>
      ) : null}

      <div className="rounded-lg border border-line bg-mist/50 px-3 py-2 text-xs" aria-live="polite">
        {previewError ? (
          <p className="text-rose">{previewError}</p>
        ) : preview && !preview.valid ? (
          <p className="text-rose">{preview.error}</p>
        ) : preview && preview.next_runs.length > 0 ? (
          <>
            <p className="font-medium text-ink">{describeTiming(t, timing)}</p>
            <p className="mt-0.5 text-slate-muted">
              {t("nextRuns", { zone: timezone })}{" "}
              {preview.next_runs
                .slice(0, 3)
                .map((iso) => formatInZone(iso, timezone))
                .join(" · ")}
            </p>
          </>
        ) : (
          <p className="text-slate-muted">{preview ? t("noNextRun") : "…"}</p>
        )}
      </div>
    </div>
  );
}

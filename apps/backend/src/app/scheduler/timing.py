"""When a schedule fires.

A schedule's timing is one of Command's frequencies (every X minutes or hours,
daily, weekly, monthly, one time) or, for schedules made before those existed,
a 5-field cron expression. Times of day are wall-clock times in the schedule's
time zone, so "daily at 09:00" stays at 09:00 across daylight-saving changes.

Every X minutes / hours counts from an ``anchor``: the first fire time, set
when the timing is saved. That keeps "every 45 minutes" honest, which cron
(``*/45``) can't express.
"""

from __future__ import annotations

import calendar
import re
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from agno.scheduler.cron import compute_next_run, validate_cron_expr
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

TimingKind = Literal["minutes", "hours", "daily", "weekly", "monthly", "once", "cron"]
DAY_NAMES = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")

# Every-X-minutes floor. Shorter loops cost a run each time and rarely help.
MIN_EVERY_MINUTES = 5
MAX_EVERY_MINUTES = 1440
MAX_EVERY_HOURS = 720


class Timing(BaseModel):
    kind: TimingKind
    every: int | None = Field(default=None, ge=1)
    time: str | None = None
    days: list[int] | None = None
    day: int | None = Field(default=None, ge=1, le=31)
    run_at: str | None = None
    cron: str | None = Field(default=None, max_length=255)
    # UTC ISO time of the first fire, for every X minutes / hours. Set by the server.
    anchor: str | None = None

    @field_validator("time")
    @classmethod
    def _hhmm(cls, value: str | None) -> str | None:
        if value is not None and not _HHMM.match(value):
            raise ValueError("Time must be HH:MM (24-hour)")
        return value

    @field_validator("days")
    @classmethod
    def _days(cls, value: list[int] | None) -> list[int] | None:
        if value is None:
            return None
        if any(day < 0 or day > 6 for day in value):
            raise ValueError("Days are 0 (Monday) to 6 (Sunday)")
        return sorted(set(value))

    @model_validator(mode="after")
    def _shape(self) -> Timing:
        """Check the fields this kind needs and drop the ones it doesn't."""
        keep: dict[str, set[str]] = {
            "minutes": {"every", "anchor"},
            "hours": {"every", "anchor"},
            "daily": {"time"},
            "weekly": {"time", "days"},
            "monthly": {"time", "day"},
            "once": {"run_at"},
            "cron": {"cron"},
        }
        for name in ("every", "time", "days", "day", "run_at", "cron", "anchor"):
            if name not in keep[self.kind]:
                setattr(self, name, None)
        if self.kind == "minutes":
            if self.every is None or not MIN_EVERY_MINUTES <= self.every <= MAX_EVERY_MINUTES:
                raise ValueError(
                    f"Every X minutes needs a number from {MIN_EVERY_MINUTES} "
                    f"to {MAX_EVERY_MINUTES}"
                )
        elif self.kind == "hours":
            if self.every is None or not 1 <= self.every <= MAX_EVERY_HOURS:
                raise ValueError(f"Every X hours needs a number from 1 to {MAX_EVERY_HOURS}")
        elif self.kind in {"daily", "weekly", "monthly"}:
            self.time = self.time or "09:00"
            if self.kind == "weekly" and not self.days:
                raise ValueError("Pick at least one day of the week")
            if self.kind == "monthly":
                self.day = self.day or 1
        elif self.kind == "once":
            if not self.run_at:
                raise ValueError("Pick a date and time to run at")
            self.run_at = _local_minute(self.run_at).strftime("%Y-%m-%dT%H:%M")
        elif self.kind == "cron":
            self.cron = (self.cron or "").strip()
            if not self.cron or not validate_cron_expr(self.cron):
                raise ValueError("Invalid cron expression; use a standard 5-field cron")
        return self

    def interval(self) -> timedelta | None:
        if self.kind == "minutes" and self.every:
            return timedelta(minutes=self.every)
        if self.kind == "hours" and self.every:
            return timedelta(hours=self.every)
        return None

    def as_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_none=True)


def _local_minute(value: str) -> datetime:
    """A naive local date-time from ``YYYY-MM-DDTHH:MM`` (seconds ignored)."""
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("Run at must be a date and time like 2027-01-31T09:00") from exc
    if parsed.tzinfo is not None:
        raise ValueError("Run at is a local time in the schedule's time zone, without an offset")
    return parsed.replace(second=0, microsecond=0)


def zone(timezone: str) -> ZoneInfo:
    try:
        return ZoneInfo(timezone)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError("Unknown timezone") from exc


def parse_timing(raw: dict[str, Any] | None, *, cron_expression: str | None = None) -> Timing:
    """The stored timing; rows from before timing existed are cron."""
    if not raw:
        return Timing(kind="cron", cron=cron_expression or "")
    try:
        return Timing.model_validate(raw)
    except ValidationError as exc:
        raise ValueError(_first_error(exc)) from exc


def _first_error(exc: ValidationError) -> str:
    message = str(exc.errors()[0].get("msg", "Invalid timing"))
    return message.removeprefix("Value error, ")


def prepare_timing(
    raw: dict[str, Any], timezone: str, *, now: datetime | None = None
) -> Timing:
    """Validate a timing an editor sent, and set its anchor if it needs one.

    A one-time schedule has to be in the future.
    """
    zone(timezone)
    try:
        timing = Timing.model_validate({**raw, "anchor": None})
    except ValidationError as exc:
        raise ValueError(_first_error(exc)) from exc
    now = now or datetime.now(UTC)
    step = timing.interval()
    if step is not None:
        timing.anchor = (now.replace(second=0, microsecond=0) + step).isoformat()
    if timing.kind == "once" and next_fire(timing, timezone, after=now) is None:
        raise ValueError("Pick a time in the future for a one-time schedule")
    return timing


def _at(day: date, clock: str, tz: ZoneInfo) -> datetime:
    hour, minute = (int(part) for part in clock.split(":"))
    # A time skipped by a daylight-saving jump resolves to the hour after it.
    return datetime.combine(day, time(hour, minute), tzinfo=tz).astimezone(UTC)


def next_fire(timing: Timing, timezone: str, *, after: datetime) -> datetime | None:
    """The first fire time strictly after ``after`` (UTC), or None if there is none."""
    tz = zone(timezone)
    after = after.astimezone(UTC)
    step = timing.interval()
    if step is not None:
        anchor = (
            datetime.fromisoformat(timing.anchor).astimezone(UTC)
            if timing.anchor
            else after.replace(second=0, microsecond=0) + step
        )
        if anchor > after:
            return anchor
        elapsed = (after - anchor) // step + 1
        return anchor + step * elapsed
    local = after.astimezone(tz).date()
    if timing.kind == "daily":
        assert timing.time is not None
        for offset in range(3):
            candidate = _at(local + timedelta(days=offset), timing.time, tz)
            if candidate > after:
                return candidate
    if timing.kind == "weekly":
        assert timing.time is not None and timing.days
        for offset in range(9):
            day = local + timedelta(days=offset)
            if day.weekday() in timing.days:
                candidate = _at(day, timing.time, tz)
                if candidate > after:
                    return candidate
    if timing.kind == "monthly":
        assert timing.time is not None and timing.day is not None
        year, month = local.year, local.month
        for _ in range(14):
            # Day 31 in a 30-day month runs on the month's last day.
            last = calendar.monthrange(year, month)[1]
            candidate = _at(date(year, month, min(timing.day, last)), timing.time, tz)
            if candidate > after:
                return candidate
            year, month = (year + 1, 1) if month == 12 else (year, month + 1)
    if timing.kind == "once":
        assert timing.run_at is not None
        candidate = _local_minute(timing.run_at).replace(tzinfo=tz).astimezone(UTC)
        return candidate if candidate > after else None
    if timing.kind == "cron":
        assert timing.cron is not None
        epoch = compute_next_run(timing.cron, timezone, after_epoch=int(after.timestamp()))
        return datetime.fromtimestamp(epoch, tz=UTC)
    return None


def upcoming(timing: Timing, timezone: str, *, after: datetime, count: int = 5) -> list[datetime]:
    runs: list[datetime] = []
    cursor = after
    while len(runs) < count:
        fire = next_fire(timing, timezone, after=cursor)
        if fire is None:
            break
        runs.append(fire)
        cursor = fire
    return runs


def describe(timing: Timing) -> str:
    """A short English label, e.g. "Weekly on Mon, Wed at 09:00"."""
    if timing.kind == "minutes":
        return f"Every {timing.every} minute{'s' if timing.every != 1 else ''}"
    if timing.kind == "hours":
        return f"Every {timing.every} hour{'s' if timing.every != 1 else ''}"
    if timing.kind == "daily":
        return f"Daily at {timing.time}"
    if timing.kind == "weekly":
        days = timing.days or []
        names = (
            "weekdays" if days == [0, 1, 2, 3, 4] else ", ".join(DAY_NAMES[d] for d in days)
        )
        return f"Weekly on {names} at {timing.time}"
    if timing.kind == "monthly":
        return f"Monthly on day {timing.day} at {timing.time}"
    if timing.kind == "once":
        return f"Once at {(timing.run_at or '').replace('T', ' ')}"
    return f"Cron {timing.cron}"

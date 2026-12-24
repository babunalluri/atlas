import { describe, expect, it } from "vitest";

import { defaultTiming, formatInZone, runStatusTone } from "@/lib/api/schedules";

describe("defaultTiming", () => {
  it("starts each frequency with Command's defaults", () => {
    const now = new Date(2027, 0, 31, 15, 0);
    expect(defaultTiming("minutes")).toEqual({ kind: "minutes", every: 30 });
    expect(defaultTiming("daily")).toEqual({ kind: "daily", time: "09:00" });
    expect(defaultTiming("weekly")).toEqual({ kind: "weekly", time: "09:00", days: [0] });
    expect(defaultTiming("monthly")).toEqual({ kind: "monthly", time: "09:00", day: 1 });
    // One time: tomorrow at 09:00, across a month end.
    expect(defaultTiming("once", undefined, now)).toEqual({
      kind: "once",
      run_at: "2027-02-01T09:00",
    });
  });

  it("carries the number from minutes to hours and keeps the time of day", () => {
    expect(defaultTiming("hours", { kind: "minutes", every: 45 })).toEqual({
      kind: "hours",
      every: 45,
    });
    expect(defaultTiming("weekly", { kind: "daily", time: "07:15" })).toEqual({
      kind: "weekly",
      time: "07:15",
      days: [0],
    });
  });
});

describe("schedule display helpers", () => {
  it("shows a fire time in the schedule's own time zone", () => {
    const text = formatInZone("2027-01-06T03:30:00Z", "Asia/Kolkata");
    expect(text).toMatch(/09:00/);
  });

  it("colours run statuses", () => {
    expect(runStatusTone("completed")).toBe("success");
    expect(runStatusTone("skipped")).toBe("warning");
    expect(runStatusTone("queued")).toBe("info");
    expect(runStatusTone(null)).toBe("neutral");
  });
});

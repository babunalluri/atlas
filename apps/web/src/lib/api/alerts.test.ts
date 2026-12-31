import { describe, expect, it } from "vitest";

import { sameSettings, severityTone, thresholdProblem, type Threshold } from "@/lib/api/alerts";

const row = (threshold: number, extra: Partial<Threshold> = {}): Threshold => ({
  id: `id-${threshold}`,
  severity: "low",
  threshold,
  label: "Heads-up",
  enabled: true,
  ...extra,
});

describe("thresholdProblem", () => {
  it("accepts whole, distinct, in-range credits", () => {
    expect(thresholdProblem([row(5000), row(1000), row(0)])).toBeNull();
  });

  it("catches what the server would refuse", () => {
    expect(thresholdProblem([row(5), row(5)])).toMatch(/Two thresholds at 5 credits/);
    expect(thresholdProblem([row(-1)])).toMatch(/whole numbers/);
    expect(thresholdProblem([row(Number.NaN)])).toMatch(/whole numbers/);
    expect(thresholdProblem([row(1.5)])).toMatch(/whole numbers/);
    expect(thresholdProblem(Array.from({ length: 11 }, (_, i) => row(i)))).toMatch(/At most 10/);
  });
});

describe("sameSettings", () => {
  it("ignores order and label padding, but not real changes", () => {
    const saved = { enabled: true, thresholds: [row(5000), row(0)] };
    expect(sameSettings({ enabled: true, thresholds: [row(0), row(5000, { label: " Heads-up " })] }, saved)).toBe(true);
    expect(sameSettings({ enabled: false, thresholds: saved.thresholds }, saved)).toBe(false);
    expect(sameSettings({ enabled: true, thresholds: [row(5000), row(0, { enabled: false })] }, saved)).toBe(false);
    expect(sameSettings({ enabled: true, thresholds: [row(5000)] }, saved)).toBe(false);
  });
});

describe("severityTone", () => {
  it("escalates colour with severity", () => {
    expect([severityTone("low"), severityTone("warning"), severityTone("high")]).toEqual([
      "info",
      "warning",
      "danger",
    ]);
  });
});

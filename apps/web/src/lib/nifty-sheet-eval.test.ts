import { describe, expect, it } from "vitest";

import {
  evaluateNiftySheet,
  type NiftySheetSpec,
} from "@/lib/nifty-sheet-eval";

const SPECS: NiftySheetSpec[] = [
  { row: 1, id: "adx", label: "ADX", feed_key: "adx", rule: "lt", target: 25, gates_entry: true },
  { row: 5, id: "vix_chg", label: "VIX", feed_key: "vix_chg", rule: "abs_lte", target: 2.99, gates_entry: true },
  { row: 11, id: "oi_pct_chg", label: "OI", feed_key: "oi_pct_chg", rule: "gt", target: 50, gates_entry: true },
];

describe("evaluateNiftySheet", () => {
  it("passes when all gated rules satisfied", () => {
    const out = evaluateNiftySheet(
      { adx: 20, vix_chg: 1.5, oi_pct_chg: 60 },
      SPECS,
    );
    expect(out.entry_ready).toBe(true);
    expect(out.passed).toBe(3);
  });

  it("fails vix when beyond ±2.99 pts", () => {
    const out = evaluateNiftySheet({ adx: 10, vix_chg: 3.5, oi_pct_chg: 60 }, SPECS);
    const vix = out.rows.find((r) => r.id === "vix_chg");
    expect(vix?.passed).toBe(false);
    expect(vix?.target).toBe("within ±2.99 pts");
  });
});

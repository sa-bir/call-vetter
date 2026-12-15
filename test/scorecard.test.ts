import { describe, expect, it } from "vitest";
import { horizonScore, nowChange, rowSnapshot, summarize, type Snapshot, type SummaryRow } from "../src/scorecard.js";

const ok = (price: number | null, liquidity: number | null = 50000): Snapshot => ({ status: "ok", at: "2026-12-16T05:00:00.000Z", price, liquidity });
const notFound: Snapshot = { status: "not_found", at: "2026-12-16T05:00:00.000Z", price: null, liquidity: null };
const pending: Snapshot = { status: null, at: null, price: null, liquidity: null };
const missed: Snapshot = { status: "missed", at: "2026-12-16T09:00:00.000Z", price: null, liquidity: null };

describe("horizonScore (24h rules)", () => {
  it("avoid is right when the token dropped >= 30% or its liquidity is gone, wrong otherwise", () => {
    expect(horizonScore("avoid", 1, ok(0.7))).toMatchObject({ outcome: "right", return_pct: -30, dropped: true });
    expect(horizonScore("avoid", 1, ok(0.71))).toMatchObject({ outcome: "wrong", dropped: false });
    expect(horizonScore("avoid", 1, ok(1.5))).toMatchObject({ outcome: "wrong", return_pct: 50 });
    expect(horizonScore("avoid", 1, ok(1.5, 300))).toMatchObject({ outcome: "right", liquidity_gone: true });
    expect(horizonScore("avoid", 1, notFound)).toMatchObject({ outcome: "right", dropped: true, liquidity_gone: true });
  });
  it("pass is right when the token did not drop >= 30%, wrong on a drop or a rug", () => {
    expect(horizonScore("pass", 1, ok(0.75))).toMatchObject({ outcome: "right", return_pct: -25 });
    expect(horizonScore("pass", 1, ok(3))).toMatchObject({ outcome: "right" });
    expect(horizonScore("pass", 1, ok(0.5))).toMatchObject({ outcome: "wrong", dropped: true });
    expect(horizonScore("pass", 1, ok(2, 10))).toMatchObject({ outcome: "wrong", liquidity_gone: true });
  });
  it("watch and abstain are not scored but still say whether the token dropped (base rate)", () => {
    expect(horizonScore("watch", 1, ok(0.2))).toMatchObject({ outcome: "not_scored", dropped: true });
    expect(horizonScore("abstain", 1, ok(1.1))).toMatchObject({ outcome: "not_scored", dropped: false });
  });
  it("pending until the snapshot exists; missed windows and unknown prices are not scored", () => {
    expect(horizonScore("pass", 1, pending)).toMatchObject({ outcome: "pending", dropped: null });
    expect(horizonScore("avoid", 1, missed)).toMatchObject({ outcome: "missed", dropped: null });
    expect(horizonScore("avoid", null, ok(1))).toMatchObject({ outcome: "no_price", dropped: null });
    // No price at verdict time, but the token is gone: still a drop.
    expect(horizonScore("avoid", null, notFound)).toMatchObject({ outcome: "right" });
  });
  it("reads snapshot columns from a D1 row", () => {
    const row = { snap_1h_status: "ok", snap_1h_at: "t", snap_1h_price: 2, snap_1h_liquidity: 9, snap_24h_status: null };
    expect(rowSnapshot(row, "1h")).toEqual({ status: "ok", at: "t", price: 2, liquidity: 9 });
    expect(rowSnapshot(row, "24h")).toEqual({ status: null, at: null, price: null, liquidity: null });
  });
  it("now is context: change and liquidity flag only", () => {
    expect(nowChange(1, 1.94, 1352, true)).toEqual({ return_pct: 94, liquidity_gone: false });
    expect(nowChange(1, null, null, false)).toEqual({ return_pct: null, liquidity_gone: true });
  });
});

describe("summarize", () => {
  const row = (decision: string, confidence: number, h24: Snapshot, source = "auto", h1: Snapshot = pending): SummaryRow => ({
    decision,
    confidence,
    source,
    h1: horizonScore(decision, 1, h1),
    h24: horizonScore(decision, 1, h24),
  });
  it("hit rate per decision at 24h, base rate of drops, abstain rate, counts by source", () => {
    const rows = [
      row("avoid", 0.8, ok(0.2)), // right
      row("avoid", 0.7, notFound), // right
      row("avoid", 0.6, ok(1.2)), // wrong
      row("pass", 0.6, ok(1.05), "user"), // right
      row("pass", 0.9, ok(0.4)), // wrong
      row("watch", 0.5, ok(0.5)), // dropped, not scored
      row("abstain", 0.5, ok(1)), // held, not scored
      row("abstain", 0.5, pending), // pending
      row("pass", 0.5, missed), // missed
    ];
    const s = summarize(rows);
    expect(s).toMatchObject({ total: 9, by_decision: { avoid: 3, pass: 3, watch: 1, abstain: 2 }, by_source: { auto: 8, user: 1 }, abstain_rate: 0.22 });
    expect(s.h24).toMatchObject({
      scored: 5,
      right: 3,
      wrong: 2,
      hit_rate: 0.6,
      pending: 1,
      missed: 1,
      avoid: { scored: 3, right: 2, wrong: 1, hit_rate: 0.67 },
      pass: { scored: 2, right: 1, wrong: 1, hit_rate: 0.5 },
      // known outcomes: 7 (all but pending and missed); dropped: avoid x2, pass 0.4, watch 0.5
      base_rate_drop: { known: 7, dropped: 4, rate: 0.57 },
      avg_conf_right: 0.7,
      avg_conf_wrong: 0.75,
    });
    expect(s.h1).toMatchObject({ scored: 0, pending: 9, hit_rate: null, base_rate_drop: { known: 0, rate: null } });
  });
  it("empty record", () => {
    expect(summarize([])).toMatchObject({ total: 0, abstain_rate: null, h24: { scored: 0, hit_rate: null } });
  });
});

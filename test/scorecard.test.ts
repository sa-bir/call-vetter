import { describe, expect, it } from "vitest";
import { MIN_FOR_RATE, droppedAtVerdict, horizonScore, nowChange, rowSnapshot, summarize, type AtVerdict, type Snapshot, type SummaryRow } from "../src/scorecard.js";

const ok = (price: number | null, liquidity: number | null = 50000): Snapshot => ({ status: "ok", at: "2026-12-16T05:00:00.000Z", price, liquidity });
const notFound: Snapshot = { status: "not_found", at: "2026-12-16T05:00:00.000Z", price: null, liquidity: null };
const unconfirmed: Snapshot = { status: "unconfirmed_not_found", at: "2026-12-16T05:00:00.000Z", price: null, liquidity: null };
const pending: Snapshot = { status: null, at: null, price: null, liquidity: null };
const missed: Snapshot = { status: "missed", at: "2026-12-16T09:00:00.000Z", price: null, liquidity: null };
/** Priced at `price` with healthy liquidity when the verdict was made. */
const at = (price: number | null = 1, liquidity: number | null = 50000, extra: Partial<AtVerdict> = {}): AtVerdict => ({ price, liquidity, ...extra });

describe("horizonScore (24h rules)", () => {
  it("avoid is right when the token dropped >= 30% or its liquidity fell under $1k, wrong otherwise", () => {
    expect(horizonScore("avoid", at(), ok(0.7))).toMatchObject({ outcome: "right", return_pct: -30, dropped: true });
    expect(horizonScore("avoid", at(), ok(0.71))).toMatchObject({ outcome: "wrong", dropped: false });
    expect(horizonScore("avoid", at(), ok(1.5))).toMatchObject({ outcome: "wrong", return_pct: 50 });
    expect(horizonScore("avoid", at(), ok(1.5, 300))).toMatchObject({ outcome: "right", liquidity_gone: true });
    expect(horizonScore("avoid", at(), notFound)).toMatchObject({ outcome: "right", dropped: true, liquidity_gone: true });
  });
  it("pass is right when the token did not drop >= 30%, wrong on a drop or a rug", () => {
    expect(horizonScore("pass", at(), ok(0.75))).toMatchObject({ outcome: "right", return_pct: -25 });
    expect(horizonScore("pass", at(), ok(3))).toMatchObject({ outcome: "right" });
    expect(horizonScore("pass", at(), ok(0.5))).toMatchObject({ outcome: "wrong", dropped: true });
    expect(horizonScore("pass", at(), ok(2, 10))).toMatchObject({ outcome: "wrong", liquidity_gone: true });
  });
  it("watch and abstain are not scored but still say whether the token dropped (base rate)", () => {
    expect(horizonScore("watch", at(), ok(0.2))).toMatchObject({ outcome: "not_scored", dropped: true });
    expect(horizonScore("abstain", at(), ok(1.1))).toMatchObject({ outcome: "not_scored", dropped: false });
  });
  it("pending until the snapshot exists; missed windows and unknown prices are not scored", () => {
    expect(horizonScore("pass", at(), pending)).toMatchObject({ outcome: "pending", dropped: null });
    expect(horizonScore("avoid", at(), missed)).toMatchObject({ outcome: "missed", dropped: null });
    expect(horizonScore("avoid", at(null), ok(1))).toMatchObject({ outcome: "no_price", dropped: null });
    // No price at verdict time, but the token is gone: still a drop.
    expect(horizonScore("avoid", at(null), notFound)).toMatchObject({ outcome: "right" });
  });
  it("a first read without the token is pending, not a delisting", () => {
    expect(horizonScore("avoid", at(), unconfirmed)).toMatchObject({ outcome: "pending", dropped: null, liquidity_gone: false });
  });
  it("a token already dropped at the verdict is excluded: no free 'avoid = right', nothing in the base rate", () => {
    expect(droppedAtVerdict(at(1, 999))).toBe(true);
    expect(droppedAtVerdict(at(1, 1000))).toBe(false);
    expect(droppedAtVerdict(at(1, null))).toBe(false);
    expect(droppedAtVerdict(at(null, null, { listed: false }))).toBe(true);
    // $800 of liquidity at the verdict, $300 a day later: avoid would have been "right" for free.
    expect(horizonScore("avoid", at(1, 800), ok(1, 300))).toMatchObject({ outcome: "excluded", dropped: null, liquidity_gone: false });
    expect(horizonScore("avoid", at(1, 800), notFound)).toMatchObject({ outcome: "excluded", dropped: null });
    expect(horizonScore("pass", at(1, 800), ok(0.1))).toMatchObject({ outcome: "excluded", dropped: null, return_pct: -90 });
    expect(horizonScore("abstain", at(null, null, { listed: false }), notFound)).toMatchObject({ outcome: "excluded", dropped: null });
    expect(horizonScore("avoid", at(1, 800), pending)).toMatchObject({ outcome: "excluded" });
  });
  it("low liquidity is a drop only when it was at or above $1k at the verdict", () => {
    // The live case: $1.3k at the verdict, under $1k later: that is a fall.
    expect(horizonScore("avoid", at(1, 1300), ok(1, 900))).toMatchObject({ outcome: "right", liquidity_gone: true });
    // Liquidity at the verdict unknown (records made before it was stored): low liquidity alone is not a drop; the price rule still applies.
    expect(horizonScore("avoid", at(1, null), ok(1, 300))).toMatchObject({ outcome: "wrong", dropped: false, liquidity_gone: false });
    expect(horizonScore("avoid", at(1, null), ok(0.5, 300))).toMatchObject({ outcome: "right", dropped: true });
  });
  it("a repeat verdict on a token is not scored and not in the base rate", () => {
    expect(horizonScore("avoid", at(1, 50000, { repeat: true }), ok(0.1))).toMatchObject({ outcome: "repeat", dropped: null, return_pct: null });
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
  const row = (decision: string, confidence: number, h24: Snapshot, source = "auto", a: AtVerdict = at()): SummaryRow => ({
    decision,
    confidence,
    source,
    h1: horizonScore(decision, a, pending),
    h24: horizonScore(decision, a, h24),
  });
  const rows = [
    row("avoid", 0.8, ok(0.2)), // right
    row("avoid", 0.7, notFound), // right
    row("avoid", 0.6, ok(1.2)), // wrong
    row("pass", 0.6, ok(1.05)), // right
    row("pass", 0.9, ok(0.4)), // wrong
    row("watch", 0.5, ok(0.5)), // dropped, not scored
    row("abstain", 0.5, ok(1)), // held, not scored
    row("abstain", 0.5, pending), // pending
    row("pass", 0.5, missed), // missed
    row("avoid", 0.9, ok(1, 100), "auto", at(1, 500)), // already under $1k at the verdict: excluded
    row("avoid", 0.9, ok(0.1), "auto", at(1, 50000, { repeat: true })), // repeat on a token: not counted
  ];
  it("counts per decision, base rate of drops, and what is left out", () => {
    const s = summarize(rows);
    expect(s).toMatchObject({ total: 11, by_decision: { avoid: 5, pass: 3, watch: 1, abstain: 2 }, by_source: { auto: 11 }, abstain_rate: 0.18, min_for_rate: 5 });
    expect(s.h24).toMatchObject({
      scored: 5,
      right: 3,
      wrong: 2,
      hit_rate: 0.6,
      pending: 1,
      missed: 1,
      excluded: 1,
      repeat: 1,
      // Fewer than 5 scored per decision: counts, no rate.
      avoid: { scored: 3, right: 2, wrong: 1, hit_rate: null },
      pass: { scored: 2, right: 1, wrong: 1, hit_rate: null },
      // known outcomes: 7 (not the pending, missed, excluded or repeat rows); dropped: avoid x2, pass 0.4, watch 0.5
      base_rate_drop: { known: 7, dropped: 4, rate: 0.57 },
      avg_conf_right: 0.7,
      avg_conf_wrong: 0.75,
    });
    expect(s.h1).toMatchObject({ scored: 0, pending: 9, excluded: 1, repeat: 1, hit_rate: null, base_rate_drop: { known: 0, rate: null } });
  });
  it(`gives a rate only from ${MIN_FOR_RATE} verdicts: one abstain is not "100% abstained"`, () => {
    expect(summarize([row("abstain", 0.5, pending)])).toMatchObject({ total: 1, by_decision: { abstain: 1 }, abstain_rate: null });
    const four = summarize([1, 2, 3, 4].map(() => row("avoid", 0.7, ok(0.2))));
    expect(four.h24).toMatchObject({ avoid: { scored: 4, right: 4, hit_rate: null }, hit_rate: null, base_rate_drop: { known: 4, dropped: 4, rate: null } });
    const five = summarize([1, 2, 3, 4, 5].map((i) => row("avoid", 0.7, ok(i === 5 ? 1.2 : 0.2))));
    expect(five.h24).toMatchObject({ avoid: { scored: 5, right: 4, hit_rate: 0.8 }, hit_rate: 0.8, base_rate_drop: { known: 5, dropped: 4, rate: 0.8 } });
    expect(five.abstain_rate).toBe(0);
  });
  it("empty record", () => {
    expect(summarize([])).toMatchObject({ total: 0, abstain_rate: null, h24: { scored: 0, hit_rate: null } });
  });
});

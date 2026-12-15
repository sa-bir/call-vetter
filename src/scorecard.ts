// Scoring past verdicts at fixed horizons (+1h, +24h) from price snapshots the cron stores.
// Rules are deliberately simple and public (README, "Scorecard rules"). The 24h horizon is the
// headline; 1h is shown alongside, and "now" (re-priced on page load) is context, never scored.

export type Horizon = "1h" | "24h";

/** When each snapshot is due, and how late the cron may take it before it counts as missed. */
export const HORIZONS: Record<Horizon, { hours: number; graceHours: number }> = {
  "1h": { hours: 1, graceHours: 0.5 },
  "24h": { hours: 24, graceHours: 2 },
};

/** A fall of this much (percent, vs the price the agent saw) counts as "dropped". */
export const DROP_PCT = -30;
/** Liquidity under this (USD) counts as gone, i.e. dropped. */
export const GONE_LIQUIDITY_USD = 1000;

export type SnapshotStatus = "ok" | "not_found" | "missed";

export interface Snapshot {
  status: SnapshotStatus | null; // null: not taken yet
  at: string | null;
  price: number | null;
  liquidity: number | null;
}

export type Outcome = "right" | "wrong" | "pending" | "missed" | "not_scored" | "no_price";

export interface HorizonScore {
  outcome: Outcome;
  return_pct: number | null;
  /** Fell >= 30% or liquidity gone. null when unknown (pending, missed, no price). */
  dropped: boolean | null;
  liquidity_gone: boolean;
}

export const SCORED_DECISIONS = ["avoid", "pass"] as const;

export function returnPct(priceAt: number | null, price: number | null): number | null {
  if (!priceAt || price === null || !Number.isFinite(price)) return null;
  return Math.round(((price - priceAt) / priceAt) * 10000) / 100;
}

/**
 * Score one verdict at one horizon.
 *   dropped = CoinGecko no longer lists the token, or liquidity < $1k, or the price fell >= 30%.
 *   avoid: right if dropped, wrong otherwise.
 *   pass:  right if not dropped, wrong if dropped.
 *   watch / abstain: not scored (but still counted in the base rate of drops).
 */
export function horizonScore(decision: string, priceAt: number | null, snap: Snapshot): HorizonScore {
  if (!snap.status) return { outcome: "pending", return_pct: null, dropped: null, liquidity_gone: false };
  if (snap.status === "missed") return { outcome: "missed", return_pct: null, dropped: null, liquidity_gone: false };
  const gone = snap.status === "not_found" || (snap.liquidity !== null && snap.liquidity < GONE_LIQUIDITY_USD);
  const ret = snap.status === "ok" ? returnPct(priceAt, snap.price) : null;
  const dropped: boolean | null = gone ? true : ret === null ? null : ret <= DROP_PCT;
  const scored = (SCORED_DECISIONS as readonly string[]).includes(decision);
  if (!scored) return { outcome: "not_scored", return_pct: ret, dropped, liquidity_gone: gone };
  if (dropped === null) return { outcome: "no_price", return_pct: ret, dropped, liquidity_gone: gone };
  const right = decision === "avoid" ? dropped : !dropped;
  return { outcome: right ? "right" : "wrong", return_pct: ret, dropped, liquidity_gone: gone };
}

/** The "now" column: change since the verdict, re-priced on page load. Context only. */
export function nowChange(priceAt: number | null, priceNow: number | null, liquidityNow: number | null, foundNow: boolean) {
  return {
    return_pct: foundNow ? returnPct(priceAt, priceNow) : null,
    liquidity_gone: !foundNow || (liquidityNow !== null && liquidityNow < GONE_LIQUIDITY_USD),
  };
}

export interface DecisionRate {
  scored: number;
  right: number;
  wrong: number;
  hit_rate: number | null; // right / scored
}

export interface HorizonSummary {
  horizon: Horizon;
  scored: number; // avoid + pass with a right/wrong outcome
  pending: number;
  missed: number;
  no_price: number;
  right: number;
  wrong: number;
  hit_rate: number | null;
  /** avoid: share that dropped. pass: share that did not drop. */
  avoid: DecisionRate;
  pass: DecisionRate;
  /** Of every verdict with a known outcome at this horizon (any decision), the share that dropped. */
  base_rate_drop: { known: number; dropped: number; rate: number | null };
  avg_conf_right: number | null;
  avg_conf_wrong: number | null;
}

export interface SummaryRow {
  decision: string;
  confidence: number;
  source: string;
  h1: HorizonScore;
  h24: HorizonScore;
}

export interface Summary {
  total: number;
  by_decision: Record<string, number>;
  by_source: Record<string, number>;
  abstain_rate: number | null;
  h24: HorizonSummary;
  h1: HorizonSummary;
}

const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 100) / 100 : null);

function horizonSummary(horizon: Horizon, rows: SummaryRow[]): HorizonSummary {
  const key = horizon === "1h" ? "h1" : "h24";
  const per: Record<"avoid" | "pass", DecisionRate> = {
    avoid: { scored: 0, right: 0, wrong: 0, hit_rate: null },
    pass: { scored: 0, right: 0, wrong: 0, hit_rate: null },
  };
  let pending = 0,
    missed = 0,
    noPrice = 0,
    known = 0,
    dropped = 0,
    cr = 0,
    cw = 0;
  for (const r of rows) {
    const s = r[key];
    if (s.outcome === "pending") pending++;
    else if (s.outcome === "missed") missed++;
    else if (s.outcome === "no_price") noPrice++;
    if (s.dropped !== null) {
      known++;
      if (s.dropped) dropped++;
    }
    if ((s.outcome === "right" || s.outcome === "wrong") && (r.decision === "avoid" || r.decision === "pass")) {
      const d = per[r.decision];
      d.scored++;
      if (s.outcome === "right") {
        d.right++;
        cr += r.confidence;
      } else {
        d.wrong++;
        cw += r.confidence;
      }
    }
  }
  for (const d of Object.values(per)) d.hit_rate = ratio(d.right, d.scored);
  const right = per.avoid.right + per.pass.right;
  const wrong = per.avoid.wrong + per.pass.wrong;
  return {
    horizon,
    scored: right + wrong,
    pending,
    missed,
    no_price: noPrice,
    right,
    wrong,
    hit_rate: ratio(right, right + wrong),
    avoid: per.avoid,
    pass: per.pass,
    base_rate_drop: { known, dropped, rate: ratio(dropped, known) },
    avg_conf_right: right ? Math.round((cr / right) * 100) / 100 : null,
    avg_conf_wrong: wrong ? Math.round((cw / wrong) * 100) / 100 : null,
  };
}

export function summarize(rows: SummaryRow[]): Summary {
  const by: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const r of rows) {
    by[r.decision] = (by[r.decision] || 0) + 1;
    bySource[r.source] = (bySource[r.source] || 0) + 1;
  }
  return {
    total: rows.length,
    by_decision: by,
    by_source: bySource,
    abstain_rate: ratio(by.abstain || 0, rows.length),
    h24: horizonSummary("24h", rows),
    h1: horizonSummary("1h", rows),
  };
}

/** Snapshot columns of a D1 row -> Snapshot. */
export function rowSnapshot(row: any, h: Horizon): Snapshot {
  const k = h === "1h" ? "snap_1h" : "snap_24h";
  return { status: row[`${k}_status`] ?? null, at: row[`${k}_at`] ?? null, price: row[`${k}_price`] ?? null, liquidity: row[`${k}_liquidity`] ?? null };
}

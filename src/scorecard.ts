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
/** Liquidity that falls under this (USD) counts as gone, i.e. dropped; a token already under it at the verdict is not scored. */
export const GONE_LIQUIDITY_USD = 1000;

/**
 * "unconfirmed_not_found": CoinGecko's answer did not contain the token on the first read. It is
 * read again on a later cron run and only then stored as "not_found"; until then it is pending.
 */
export type SnapshotStatus = "ok" | "not_found" | "missed" | "unconfirmed_not_found";

export interface Snapshot {
  status: SnapshotStatus | null; // null: not taken yet
  at: string | null;
  price: number | null;
  liquidity: number | null;
}

/**
 * excluded: the token was already in the dropped state when the verdict was made.
 * repeat: an earlier listed verdict on the same token is the scored one.
 */
export type Outcome = "right" | "wrong" | "pending" | "missed" | "not_scored" | "no_price" | "excluded" | "repeat";

export interface HorizonScore {
  outcome: Outcome;
  return_pct: number | null;
  /** Fell >= 30%, liquidity fell under $1k, or delisted. null when unknown or not counted (pending, missed, no price, excluded, repeat). */
  dropped: boolean | null;
  liquidity_gone: boolean;
}

/** What was known about the token when the verdict was made. */
export interface AtVerdict {
  price: number | null;
  /** Liquidity across pools; null when the record does not hold it (verdicts made before it was stored). */
  liquidity: number | null;
  /** False when CoinGecko had no record of the token. */
  listed?: boolean | null;
  /** True when an earlier listed verdict on the same mint exists. */
  repeat?: boolean;
}

export const SCORED_DECISIONS = ["avoid", "pass"] as const;

export function returnPct(priceAt: number | null, price: number | null): number | null {
  if (!priceAt || price === null || !Number.isFinite(price)) return null;
  return Math.round(((price - priceAt) / priceAt) * 10000) / 100;
}

/** Already "dropped" when the verdict was made: not listed by CoinGecko, or liquidity under $1k. */
export function droppedAtVerdict(at: AtVerdict): boolean {
  return at.listed === false || (at.liquidity !== null && at.liquidity < GONE_LIQUIDITY_USD);
}

/**
 * Score one verdict at one horizon.
 *   repeat    a later verdict on a token that already has a listed one: not scored, not in the base rate.
 *   excluded  the token was already dropped at verdict time (not listed, or liquidity < $1k):
 *             nothing could change after the verdict, so not scored and not in the base rate.
 *   dropped = CoinGecko no longer lists the token (confirmed by two reads), or liquidity fell from
 *             $1k or more at the verdict to under $1k, or the price fell >= 30%.
 *             When the liquidity at the verdict is unknown, low liquidity alone is not a drop.
 *   avoid: right if dropped, wrong otherwise.
 *   pass:  right if not dropped, wrong if dropped.
 *   watch / abstain: not scored (but still counted in the base rate of drops).
 */
export function horizonScore(decision: string, at: AtVerdict, snap: Snapshot): HorizonScore {
  const none = (outcome: Outcome): HorizonScore => ({ outcome, return_pct: null, dropped: null, liquidity_gone: false });
  if (at.repeat) return none("repeat");
  const ret = snap.status === "ok" ? returnPct(at.price, snap.price) : null;
  if (droppedAtVerdict(at)) return { ...none("excluded"), return_pct: ret };
  if (!snap.status || snap.status === "unconfirmed_not_found") return none("pending");
  if (snap.status === "missed") return none("missed");
  const liquidityFell = at.liquidity !== null && snap.liquidity !== null && snap.liquidity < GONE_LIQUIDITY_USD;
  const gone = snap.status === "not_found" || liquidityFell;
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

/** No rate (hit rate, base rate, abstain share) is given from fewer verdicts than this; the counts always are. */
export const MIN_FOR_RATE = 5;

export interface DecisionRate {
  scored: number;
  right: number;
  wrong: number;
  hit_rate: number | null; // right / scored; null under MIN_FOR_RATE scored
}

export interface HorizonSummary {
  horizon: Horizon;
  scored: number; // avoid + pass with a right/wrong outcome
  pending: number;
  missed: number;
  no_price: number;
  /** Already dropped at verdict time: not scored, not in the base rate. */
  excluded: number;
  /** Later verdicts on a token that already has one: not scored, not in the base rate. */
  repeat: number;
  right: number;
  wrong: number;
  hit_rate: number | null;
  /** avoid: share that dropped. pass: share that did not drop. */
  avoid: DecisionRate;
  pass: DecisionRate;
  /** Of every counted verdict with a known outcome at this horizon (any decision), the share that dropped. */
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
  min_for_rate: number;
  h24: HorizonSummary;
  h1: HorizonSummary;
}

/** a / b to two decimals; null when b is under MIN_FOR_RATE. */
const ratio = (a: number, b: number) => (b >= MIN_FOR_RATE ? Math.round((a / b) * 100) / 100 : null);

function horizonSummary(horizon: Horizon, rows: SummaryRow[]): HorizonSummary {
  const key = horizon === "1h" ? "h1" : "h24";
  const per: Record<"avoid" | "pass", DecisionRate> = {
    avoid: { scored: 0, right: 0, wrong: 0, hit_rate: null },
    pass: { scored: 0, right: 0, wrong: 0, hit_rate: null },
  };
  let pending = 0,
    missed = 0,
    noPrice = 0,
    excluded = 0,
    repeat = 0,
    known = 0,
    dropped = 0,
    cr = 0,
    cw = 0;
  for (const r of rows) {
    const s = r[key];
    if (s.outcome === "pending") pending++;
    else if (s.outcome === "missed") missed++;
    else if (s.outcome === "no_price") noPrice++;
    else if (s.outcome === "excluded") excluded++;
    else if (s.outcome === "repeat") repeat++;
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
    excluded,
    repeat,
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
    min_for_rate: MIN_FOR_RATE,
    h24: horizonSummary("24h", rows),
    h1: horizonSummary("1h", rows),
  };
}

/** Snapshot columns of a D1 row -> Snapshot. */
export function rowSnapshot(row: any, h: Horizon): Snapshot {
  const k = h === "1h" ? "snap_1h" : "snap_24h";
  return { status: row[`${k}_status`] ?? null, at: row[`${k}_at`] ?? null, price: row[`${k}_price`] ?? null, liquidity: row[`${k}_liquidity`] ?? null };
}

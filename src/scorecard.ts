// Scoring past verdicts against what the token did since (re-priced with CoinGecko).
// Rules are deliberately simple and public (README, "Scorecard rules").

export type Outcome = "right" | "wrong" | "flat" | "too_early" | "not_scored" | "no_price";

export interface ScoreInput {
  decision: string;
  price_at: number | null;
  price_now: number | null;
  liquidity_now: number | null;
  found_now: boolean;
  age_hours: number;
}

export interface Score {
  outcome: Outcome;
  return_pct: number | null;
  liquidity_gone: boolean;
}

export const MIN_AGE_HOURS = 1;
export const GONE_LIQUIDITY_USD = 1000;

export function scoreVerdict(s: ScoreInput): Score {
  const gone = !s.found_now || (s.liquidity_now !== null && s.liquidity_now < GONE_LIQUIDITY_USD);
  const ret = s.price_at && s.price_now !== null ? Math.round(((s.price_now - s.price_at) / s.price_at) * 10000) / 100 : null;
  if (s.decision === "watch" || s.decision === "abstain") return { outcome: "not_scored", return_pct: ret, liquidity_gone: gone };
  if (s.age_hours < MIN_AGE_HOURS) return { outcome: "too_early", return_pct: ret, liquidity_gone: gone };
  if (ret === null && !gone) return { outcome: "no_price", return_pct: null, liquidity_gone: gone };
  if (s.decision === "avoid") {
    if (gone || (ret !== null && ret <= -20)) return { outcome: "right", return_pct: ret, liquidity_gone: gone };
    if (ret !== null && ret >= 20) return { outcome: "wrong", return_pct: ret, liquidity_gone: gone };
    return { outcome: "flat", return_pct: ret, liquidity_gone: gone };
  }
  // pass
  if (gone || (ret !== null && ret <= -20)) return { outcome: "wrong", return_pct: ret, liquidity_gone: gone };
  if (ret !== null && ret >= 10) return { outcome: "right", return_pct: ret, liquidity_gone: gone };
  return { outcome: "flat", return_pct: ret, liquidity_gone: gone };
}

export interface Summary {
  total: number;
  by_decision: Record<string, number>;
  scored: number;
  right: number;
  wrong: number;
  flat: number;
  hit_rate: number | null; // right / (right + wrong)
  avg_conf_right: number | null;
  avg_conf_wrong: number | null;
  abstain_rate: number | null;
}

export function summarize(rows: { decision: string; confidence: number; score: Score }[]): Summary {
  const by: Record<string, number> = {};
  let right = 0,
    wrong = 0,
    flat = 0,
    cr = 0,
    cw = 0;
  for (const r of rows) {
    by[r.decision] = (by[r.decision] || 0) + 1;
    if (r.score.outcome === "right") {
      right++;
      cr += r.confidence;
    } else if (r.score.outcome === "wrong") {
      wrong++;
      cw += r.confidence;
    } else if (r.score.outcome === "flat") flat++;
  }
  const avg = (s: number, n: number) => (n ? Math.round((s / n) * 100) / 100 : null);
  return {
    total: rows.length,
    by_decision: by,
    scored: right + wrong + flat,
    right,
    wrong,
    flat,
    hit_rate: right + wrong ? Math.round((right / (right + wrong)) * 100) / 100 : null,
    avg_conf_right: avg(cr, right),
    avg_conf_wrong: avg(cw, wrong),
    abstain_rate: rows.length ? Math.round(((by.abstain || 0) / rows.length) * 100) / 100 : null,
  };
}

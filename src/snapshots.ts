// Fixed-horizon price snapshots. The cron (every 15 minutes) reads each verdict's token price
// once at +1h and once at +24h and stores it; the scorecard scores against those, not "now".
// A snapshot the cron could not take inside its window is stored as "missed", never filled
// later with a price from another time.
//
// A token is stored as "not_found" (delisted, which scores as a drop) only after two reads on
// two different cron runs both came back without it: the first miss is stored as
// "unconfirmed_not_found" (shown as pending) and the next run reads again. A 404 for the whole
// request is a failed read, not a delisting.

import { multiPrices, type CoinGecko } from "./coingecko.js";
import { HORIZONS, type Horizon } from "./scorecard.js";

export const UNCONFIRMED = "unconfirmed_not_found";

export interface DueRow {
  id: string;
  mint: string;
  created_at: string;
  snap_1h_status: string | null;
  snap_24h_status: string | null;
}

export interface SnapshotPlan {
  take: { id: string; mint: string; horizon: Horizon }[];
  miss: { id: string; horizon: Horizon }[];
  /** First read did not find the token: read once more. `inWindow`: a price found now may still be stored. */
  confirm: { id: string; mint: string; horizon: Horizon; inWindow: boolean }[];
}

const H_ORDER: Horizon[] = ["1h", "24h"];
const col = (h: Horizon) => (h === "1h" ? "snap_1h" : "snap_24h");

/** Which snapshots are due now (take), which windows have passed untaken (miss), which misses need their second read (confirm). */
export function planSnapshots(rows: DueRow[], now: number): SnapshotPlan {
  const plan: SnapshotPlan = { take: [], miss: [], confirm: [] };
  for (const r of rows) {
    const t = Date.parse(r.created_at);
    if (!Number.isFinite(t)) continue;
    const ageH = (now - t) / 3_600_000;
    for (const h of H_ORDER) {
      const status = h === "1h" ? r.snap_1h_status : r.snap_24h_status;
      const { hours, graceHours } = HORIZONS[h];
      if (status === UNCONFIRMED) {
        plan.confirm.push({ id: r.id, mint: r.mint, horizon: h, inWindow: ageH <= hours + graceHours });
        continue;
      }
      if (status !== null) continue;
      if (ageH < hours) continue;
      if (ageH <= hours + graceHours) plan.take.push({ id: r.id, mint: r.mint, horizon: h });
      else plan.miss.push({ id: r.id, horizon: h });
    }
  }
  return plan;
}

export interface SnapshotUpdate {
  id: string;
  horizon: Horizon;
  status: "ok" | "not_found" | "missed" | typeof UNCONFIRMED;
  at: string;
  price: number | null;
  liquidity: number | null;
}

/**
 * Turn a plan plus /tokens/multi prices into row updates. `fetched` holds the mints whose batch
 * was read successfully; takes and confirms whose batch failed are left out so the next run
 * retries them. A mint missing from a successful batch: first time "unconfirmed_not_found",
 * second time (confirm) "not_found". A confirm that finds the token after all stores the price
 * if the window is still open, else "missed".
 */
export function snapshotUpdates(
  plan: SnapshotPlan,
  prices: Record<string, { price_usd: number | null; liquidity_usd: number | null }>,
  fetched: Set<string>,
  now: number,
): SnapshotUpdate[] {
  const at = new Date(now).toISOString();
  const blank = { at, price: null, liquidity: null };
  const out: SnapshotUpdate[] = plan.miss.map((m) => ({ id: m.id, horizon: m.horizon, status: "missed", ...blank }));
  for (const t of plan.take) {
    if (!fetched.has(t.mint)) continue;
    const p = prices[t.mint];
    out.push(p ? { id: t.id, horizon: t.horizon, status: "ok", at, price: p.price_usd, liquidity: p.liquidity_usd } : { id: t.id, horizon: t.horizon, status: UNCONFIRMED, ...blank });
  }
  for (const c of plan.confirm) {
    if (!fetched.has(c.mint)) continue;
    const p = prices[c.mint];
    if (!p) out.push({ id: c.id, horizon: c.horizon, status: "not_found", ...blank });
    else if (c.inWindow) out.push({ id: c.id, horizon: c.horizon, status: "ok", at, price: p.price_usd, liquidity: p.liquidity_usd });
    else out.push({ id: c.id, horizon: c.horizon, status: "missed", ...blank });
  }
  return out;
}

export const MULTI_BATCH = 30; // /tokens/multi takes up to 30 addresses
export const MAX_ROWS_PER_RUN = 90;

export interface SnapshotRunResult {
  due: number;
  taken: number;
  /** Confirmed by a second read. */
  not_found: number;
  /** First read without the token; read again on the next run. */
  unconfirmed: number;
  missed: number;
  failed_batches: number;
}

/** One cron pass: find due snapshots, price them in batches of 30, store. */
export async function fillSnapshots(db: D1Database, cg: CoinGecko, now: number): Promise<SnapshotRunResult> {
  const iso = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT id, mint, created_at, snap_1h_status, snap_24h_status FROM verdicts
       WHERE (snap_1h_status IS NULL AND created_at <= ?) OR (snap_24h_status IS NULL AND created_at <= ?)
          OR snap_1h_status = '${UNCONFIRMED}' OR snap_24h_status = '${UNCONFIRMED}'
       ORDER BY created_at ASC LIMIT ?`,
    )
    .bind(iso(HORIZONS["1h"].hours), iso(HORIZONS["24h"].hours), MAX_ROWS_PER_RUN)
    .all<DueRow>();
  const plan = planSnapshots(results || [], now);
  const mints = [...new Set([...plan.take, ...plan.confirm].map((t) => t.mint))];
  const prices: Record<string, { price_usd: number | null; liquidity_usd: number | null }> = {};
  const fetched = new Set<string>();
  let failed = 0;
  for (let i = 0; i < mints.length; i += MULTI_BATCH) {
    const batch = mints.slice(i, i + MULTI_BATCH);
    try {
      const json = await cg.tokensMulti(batch, 0);
      // A 404 (null) or a body without a data list is a failed read, never "every token is gone".
      if (!json || !Array.isArray(json.data)) throw new Error("CoinGecko /tokens/multi returned no data list");
      Object.assign(prices, multiPrices(json));
      batch.forEach((m) => fetched.add(m));
    } catch (e) {
      failed++;
      console.log(JSON.stringify({ snapshots: "batch failed", error: e instanceof Error ? e.message : String(e) }));
    }
  }
  const updates = snapshotUpdates(plan, prices, fetched, now);
  for (const u of updates) {
    const c = col(u.horizon);
    // Fixed column names from `col`, never from input. A final status is written once and never changed.
    await db
      .prepare(`UPDATE verdicts SET ${c}_status = ?, ${c}_at = ?, ${c}_price = ?, ${c}_liquidity = ? WHERE id = ? AND (${c}_status IS NULL OR ${c}_status = '${UNCONFIRMED}')`)
      .bind(u.status, u.at, u.price, u.liquidity, u.id)
      .run();
  }
  return {
    due: plan.take.length + plan.confirm.length,
    taken: updates.filter((u) => u.status === "ok").length,
    not_found: updates.filter((u) => u.status === "not_found").length,
    unconfirmed: updates.filter((u) => u.status === UNCONFIRMED).length,
    missed: updates.filter((u) => u.status === "missed").length,
    failed_batches: failed,
  };
}

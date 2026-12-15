// Fixed-horizon price snapshots. The cron (every 15 minutes) reads each verdict's token price
// once at +1h and once at +24h and stores it; the scorecard scores against those, not "now".
// A snapshot the cron could not take inside its window is stored as "missed", never filled
// later with a price from another time.

import { multiPrices, type CoinGecko } from "./coingecko.js";
import { HORIZONS, type Horizon } from "./scorecard.js";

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
}

const H_ORDER: Horizon[] = ["1h", "24h"];
const col = (h: Horizon) => (h === "1h" ? "snap_1h" : "snap_24h");

/** Which snapshots are due now (take) and which windows have passed untaken (miss). */
export function planSnapshots(rows: DueRow[], now: number): SnapshotPlan {
  const plan: SnapshotPlan = { take: [], miss: [] };
  for (const r of rows) {
    const t = Date.parse(r.created_at);
    if (!Number.isFinite(t)) continue;
    const ageH = (now - t) / 3_600_000;
    for (const h of H_ORDER) {
      if ((h === "1h" ? r.snap_1h_status : r.snap_24h_status) !== null) continue;
      const { hours, graceHours } = HORIZONS[h];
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
  status: "ok" | "not_found" | "missed";
  at: string;
  price: number | null;
  liquidity: number | null;
}

/**
 * Turn a plan plus /tokens/multi prices into row updates. `prices` holds the mints whose batch
 * succeeded (a mint missing from a successful batch is "not_found"); takes whose batch failed are
 * left out so the next run retries them while the window is open.
 */
export function snapshotUpdates(
  plan: SnapshotPlan,
  prices: Record<string, { price_usd: number | null; liquidity_usd: number | null }>,
  fetched: Set<string>,
  now: number,
): SnapshotUpdate[] {
  const at = new Date(now).toISOString();
  const out: SnapshotUpdate[] = plan.miss.map((m) => ({ id: m.id, horizon: m.horizon, status: "missed", at, price: null, liquidity: null }));
  for (const t of plan.take) {
    if (!fetched.has(t.mint)) continue;
    const p = prices[t.mint];
    out.push(p ? { id: t.id, horizon: t.horizon, status: "ok", at, price: p.price_usd, liquidity: p.liquidity_usd } : { id: t.id, horizon: t.horizon, status: "not_found", at, price: null, liquidity: null });
  }
  return out;
}

export const MULTI_BATCH = 30; // /tokens/multi takes up to 30 addresses
export const MAX_ROWS_PER_RUN = 90;

export interface SnapshotRunResult {
  due: number;
  taken: number;
  not_found: number;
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
       ORDER BY created_at ASC LIMIT ?`,
    )
    .bind(iso(HORIZONS["1h"].hours), iso(HORIZONS["24h"].hours), MAX_ROWS_PER_RUN)
    .all<DueRow>();
  const plan = planSnapshots(results || [], now);
  const mints = [...new Set(plan.take.map((t) => t.mint))];
  const prices: Record<string, { price_usd: number | null; liquidity_usd: number | null }> = {};
  const fetched = new Set<string>();
  let failed = 0;
  for (let i = 0; i < mints.length; i += MULTI_BATCH) {
    const batch = mints.slice(i, i + MULTI_BATCH);
    try {
      Object.assign(prices, multiPrices(await cg.tokensMulti(batch, 0)));
      batch.forEach((m) => fetched.add(m));
    } catch (e) {
      failed++;
      console.log(JSON.stringify({ snapshots: "batch failed", error: e instanceof Error ? e.message : String(e) }));
    }
  }
  const updates = snapshotUpdates(plan, prices, fetched, now);
  for (const u of updates) {
    const c = col(u.horizon);
    // Fixed column names from `col`, never from input. `IS NULL` keeps a snapshot write-once.
    await db
      .prepare(`UPDATE verdicts SET ${c}_status = ?, ${c}_at = ?, ${c}_price = ?, ${c}_liquidity = ? WHERE id = ? AND ${c}_status IS NULL`)
      .bind(u.status, u.at, u.price, u.liquidity, u.id)
      .run();
  }
  return {
    due: plan.take.length,
    taken: updates.filter((u) => u.status === "ok").length,
    not_found: updates.filter((u) => u.status === "not_found").length,
    missed: updates.filter((u) => u.status === "missed").length,
    failed_batches: failed,
  };
}

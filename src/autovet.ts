// The scheduled job's own calls: so the track record grows without waiting for users, the cron
// picks Solana tokens from CoinGecko's pool lists and vets them through the same pipeline as a
// user (agent loop, code guards, memo pre-registration before storing). Each is stored with
// source "auto" and a channel naming the list it came from; the scorecard's default view and
// headline numbers are these verdicts. One vet per scheduled invocation, never more.

import type { CoinGecko } from "./coingecko.js";
import { num } from "./coingecko.js";

/** Tokens never picked: SOL, stablecoins, liquid-staking SOL, wrapped majors and large caps. */
export const MAJOR_MINTS = new Set([
  "So11111111111111111111111111111111111111112", // wSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkZ6Ls4AJ6bAHmUs6", // USDT
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", // USD1
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", // USDG
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", // WBTC (Wormhole)
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", // cbBTC
  "7vfCXTUXx5WJV5JADk17DVJ4ksgAh9e8bjLxdZmV5PGj", // WETH (Wormhole)
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", // JUP
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", // RAY
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", // BONK
  "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", // WIF
  "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", // PYTH
  "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", // JTO
  "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", // PUMP
  "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", // TRUMP
]);

export type AutoChannel = "auto: new pool" | "auto: trending";

export interface Candidate {
  mint: string;
  pool: string;
  name: string;
  channel: AutoChannel;
  pool_age_minutes: number | null;
  liquidity_usd: number | null;
  volume_h1_usd: number | null;
  txns_h1: number | null;
}

/** Selection thresholds (README, "How the track record grows"). */
export const FRESH = { minAgeMinutes: 10, maxAgeMinutes: 120, minTxnsH1: 50, minVolumeH1Usd: 5000 };
export const TRENDING = { minLiquidityUsd: 10000 };

const addr = (id: unknown) => {
  if (typeof id !== "string") return null;
  const i = id.indexOf("_");
  return i >= 0 ? id.slice(i + 1) : id;
};

/** The pool's non-major token (base first), or null when both sides are majors. */
export function poolCandidate(p: any, now: number, channel: AutoChannel): Candidate | null {
  const a = p?.attributes || {};
  const base = addr(p?.relationships?.base_token?.data?.id);
  const quote = addr(p?.relationships?.quote_token?.data?.id);
  const mint = base && !MAJOR_MINTS.has(base) ? base : quote && !MAJOR_MINTS.has(quote) ? quote : null;
  if (!mint || !a.address) return null;
  const created = Date.parse(a.pool_created_at);
  const t = a.transactions?.h1;
  return {
    mint,
    pool: a.address,
    name: String(a.name ?? "").slice(0, 60),
    channel,
    pool_age_minutes: Number.isFinite(created) ? Math.round((now - created) / 60000) : null,
    liquidity_usd: num(a.reserve_in_usd),
    volume_h1_usd: num(a.volume_usd?.h1),
    txns_h1: t ? (num(t.buys) ?? 0) + (num(t.sells) ?? 0) : null,
  };
}

const list = (j: any): any[] => (Array.isArray(j?.data) ? j.data : []);

/** Fresh pools: 10-120 minutes old with real trading in the last hour, most volume first. */
export function freshCandidates(lists: any[], now: number): Candidate[] {
  const out = lists
    .flatMap((j) => list(j).map((p) => poolCandidate(p, now, "auto: new pool")))
    .filter((c): c is Candidate => !!c)
    .filter(
      (c) =>
        c.pool_age_minutes !== null &&
        c.pool_age_minutes >= FRESH.minAgeMinutes &&
        c.pool_age_minutes <= FRESH.maxAgeMinutes &&
        (c.txns_h1 ?? 0) >= FRESH.minTxnsH1 &&
        (c.volume_h1_usd ?? 0) >= FRESH.minVolumeH1Usd,
    );
  out.sort((x, y) => (y.volume_h1_usd ?? 0) - (x.volume_h1_usd ?? 0));
  return out;
}

/** Trending pools in CoinGecko's rank order, with at least $10k liquidity. */
export function trendingCandidates(json: any, now: number): Candidate[] {
  return list(json)
    .map((p) => poolCandidate(p, now, "auto: trending"))
    .filter((c): c is Candidate => !!c && (c.liquidity_usd ?? 0) >= TRENDING.minLiquidityUsd);
}

/**
 * Up to `n` tokens never vetted before, alternating the two lists. `first` says which list the
 * first pick comes from (0 fresh, 1 trending); with one vet per run the caller alternates it from
 * run to run. When one list runs dry the other fills the rest; each pick keeps the channel of the
 * list it came from.
 */
export function pickAutoCandidates(fresh: Candidate[], trending: Candidate[], vetted: Set<string>, n: number, first: 0 | 1 = 0): Candidate[] {
  const used = new Set(vetted);
  const queues = [fresh, trending].map((q) => q.filter((c) => !used.has(c.mint)));
  const out: Candidate[] = [];
  let turn: number = first;
  while (out.length < n && queues.some((q) => q.length)) {
    const q = queues[turn % 2].length ? queues[turn % 2] : queues[(turn + 1) % 2];
    const c = q.shift()!;
    turn++;
    if (used.has(c.mint)) continue;
    used.add(c.mint);
    out.push(c);
  }
  return out;
}

/**
 * One scheduled invocation vets at most this many tokens, whatever AUTO_VETS_PER_RUN says: a
 * second vet in the same invocation would eat the subrequests the first one's memo needs
 * (src/budget.ts).
 */
export const MAX_VETS_PER_INVOCATION = 1;

/** How many auto vets this run may make (0 or 1), given those already made this UTC day. */
export function autoVetAllowance(perRun: number, perDay: number, doneToday: number): number {
  const p = Number.isFinite(perRun) ? Math.floor(perRun) : 0;
  const d = Number.isFinite(perDay) ? Math.floor(perDay) : 0;
  return Math.max(0, Math.min(MAX_VETS_PER_INVOCATION, p, d - doneToday));
}

/** Candidates tried in one run when the token endpoint answers "unknown" (no model call is made for those). */
export const UNKNOWN_TOKEN_TRIES = 3;

export const DEFAULT_VET_EVERY_HOURS = 2;

const everyOf = (everyHours: number) => (Number.isFinite(everyHours) && everyHours >= 1 ? Math.floor(everyHours) : DEFAULT_VET_EVERY_HOURS);

/** Runs that vet: the first 15-minute slot of every `everyHours`-th UTC hour (0, 2, 4, … by default). */
export function isVetSlot(scheduledTime: number, everyHours: number): boolean {
  const d = new Date(scheduledTime);
  return d.getUTCHours() % everyOf(everyHours) === 0 && d.getUTCMinutes() < 15;
}

/** Which list a vet slot starts from: fresh (0) and trending (1) alternate from slot to slot. */
export function slotFirstList(scheduledTime: number, everyHours: number): 0 | 1 {
  return (Math.floor(scheduledTime / (everyOf(everyHours) * 3_600_000)) % 2) as 0 | 1;
}

/** 00:00 UTC of the day `now` is in. The daily cap counts auto vets made since then. */
export function utcDayStart(now: number): string {
  return new Date(Math.floor(now / 86_400_000) * 86_400_000).toISOString();
}

export interface AutoVetDeps {
  db: D1Database;
  cg: CoinGecko;
  vet: (c: Candidate) => Promise<{ id: string; verdict: { decision: string } }>;
  perRun: number;
  perDay: number;
  now: number;
  /** Which list the pick comes from first (slotFirstList). Default fresh. */
  first?: 0 | 1;
}

export interface AutoVetResult {
  allowance: number;
  candidates: number;
  /** Vets started in this run (0 or 1), whether or not they ended in a stored verdict. */
  attempted: number;
  vetted: { id: string; mint: string; channel: string; decision: string }[];
  errors: string[];
}

/** One scheduled vetting pass: at most one vet (a full agent run plus a memo). */
export async function runAutoVets(d: AutoVetDeps): Promise<AutoVetResult> {
  // Per UTC day, counting every stored auto verdict (with or without a memo: each cost a model run).
  const row = await d.db.prepare("SELECT COUNT(*) AS n FROM verdicts WHERE source = 'auto' AND created_at >= ?").bind(utcDayStart(d.now)).first<{ n: number }>();
  const allowance = autoVetAllowance(d.perRun, d.perDay, Number(row?.n ?? 0));
  const res: AutoVetResult = { allowance, candidates: 0, attempted: 0, vetted: [], errors: [] };
  if (!allowance) return res;

  const settle = async (p: Promise<any>) => p.catch((e) => (res.errors.push(e instanceof Error ? e.message : String(e)), null));
  const [newest, short, trending] = await Promise.all([settle(d.cg.newPools(10)), settle(d.cg.trendingPoolsShort()), settle(d.cg.trendingPools())]);
  const fresh = freshCandidates([newest, short], d.now);
  const trend = trendingCandidates(trending, d.now);
  const mints = [...new Set([...fresh, ...trend].map((c) => c.mint))].slice(0, 90);
  res.candidates = mints.length;
  if (!mints.length) return res;

  const { results } = await d.db
    .prepare(`SELECT DISTINCT mint FROM verdicts WHERE mint IN (${mints.map(() => "?").join(",")})`)
    .bind(...mints)
    .all<{ mint: string }>();
  const vetted = new Set((results || []).map((r) => r.mint));
  // One vet. If CoinGecko's token endpoint does not know a listed pool's token yet (the vet stops
  // there, before any model call), try the next candidate, three at most.
  for (const c of pickAutoCandidates(fresh, trend, vetted, UNKNOWN_TOKEN_TRIES, d.first ?? 0)) {
    res.attempted = MAX_VETS_PER_INVOCATION;
    try {
      const out = await d.vet(c);
      res.vetted.push({ id: out.id, mint: c.mint, channel: c.channel, decision: out.verdict.decision });
      break;
    } catch (e) {
      res.errors.push(`${c.mint}: ${e instanceof Error ? e.message : String(e)}`);
      if ((e as { status?: number })?.status !== 404) break;
    }
  }
  return res;
}

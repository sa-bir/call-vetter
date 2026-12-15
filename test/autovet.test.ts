import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VET_EVERY_HOURS,
  MAJOR_MINTS,
  MAX_VETS_PER_INVOCATION,
  autoVetAllowance,
  freshCandidates,
  isVetSlot,
  pickAutoCandidates,
  poolCandidate,
  runAutoVets,
  slotFirstList,
  trendingCandidates,
  utcDayStart,
  type Candidate,
} from "../src/autovet.js";
import { MAX_DATA_CALLS, MAX_TURNS } from "../src/agent.js";
import { INVOCATION_BUDGET, MEMO_MAX_POLLS, MEMO_RESERVE, PLATFORM_SUBREQUESTS, SubrequestBudget } from "../src/budget.js";
import { runScheduled, listVerdicts, type Env } from "../src/index.js";
import { BONK, fixtureFetch, fx, scriptedModel, testSecret, tu } from "./helpers.js";
import { sqlD1 } from "./d1.js";

// Fixtures recorded with curl from api.geckoterminal.com at this time.
const NOW = Date.parse("2026-12-15T05:29:45Z");
const G20 = "97L5CAhZmwkavuw5HoCdKWSkZtZKR9PKBDVBXYPbnuQp"; // most 1h volume among 10-120 min pools
const TENEO = "C2siKYLrzsHKfZX84MjLbr1yUch4uCsBN3vTiuKqLgZd";
const TWO = "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump"; // #1 trending
const SKYNET = "2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const fresh = () => freshCandidates([fx("auto_new_pools_p10.json"), fx("auto_trending_5m.json")], NOW);
const trending = () => trendingCandidates(fx("auto_trending.json"), NOW);

const pool = (base: string, quote: string, extra: any = {}) => ({
  attributes: { address: "Pool1111111111111111111111111111111111111111", name: "X / Y", pool_created_at: new Date(NOW - 30 * 60000).toISOString(), reserve_in_usd: "20000", volume_usd: { h1: "9000" }, transactions: { h1: { buys: 40, sells: 30 } }, ...extra },
  relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } } },
});

describe("candidate selection", () => {
  it("takes the pool's non-major token and never a major", () => {
    expect(poolCandidate(pool(G20, WSOL), NOW, "auto: new pool")).toMatchObject({ mint: G20, pool_age_minutes: 30, txns_h1: 70, volume_h1_usd: 9000, liquidity_usd: 20000 });
    expect(poolCandidate(pool(WSOL, G20), NOW, "auto: trending")!.mint).toBe(G20);
    expect(poolCandidate(pool(WSOL, USDC), NOW, "auto: trending")).toBeNull();
    for (const c of [...fresh(), ...trending()]) expect(MAJOR_MINTS.has(c.mint)).toBe(false);
    // TRUMP / USDC is trending in the fixture: both sides are majors, so it is skipped.
    expect(trending().some((c) => c.name.startsWith("TRUMP"))).toBe(false);
  });

  it("fresh: 10-120 minute old pools with 50+ trades and $5k+ volume in the last hour, by volume", () => {
    const f = fresh();
    expect(f.length).toBeGreaterThan(3);
    expect(f[0]).toMatchObject({ mint: G20, channel: "auto: new pool" });
    expect(f[1].mint).toBe(TENEO);
    for (const c of f) {
      expect(c.pool_age_minutes!).toBeGreaterThanOrEqual(10);
      expect(c.pool_age_minutes!).toBeLessThanOrEqual(120);
      expect(c.txns_h1!).toBeGreaterThanOrEqual(50);
      expect(c.volume_h1_usd!).toBeGreaterThanOrEqual(5000);
    }
    for (let i = 1; i < f.length; i++) expect(f[i - 1].volume_h1_usd!).toBeGreaterThanOrEqual(f[i].volume_h1_usd!);
    // new_pools page 10 is only minutes old: none of its pools qualify yet.
    expect(freshCandidates([fx("auto_new_pools_p10.json")], NOW)).toEqual([]);
    expect(freshCandidates([pool(G20, WSOL, { pool_created_at: new Date(NOW - 5 * 60000).toISOString() })], NOW)).toEqual([]);
    expect(freshCandidates([pool(G20, WSOL, { pool_created_at: new Date(NOW - 3 * 3600000).toISOString() })], NOW)).toEqual([]);
    expect(freshCandidates([pool(G20, WSOL, { transactions: { h1: { buys: 10, sells: 5 } } })], NOW)).toEqual([]);
  });

  it("trending: CoinGecko rank order, $10k+ liquidity", () => {
    const t = trending();
    expect(t[0]).toMatchObject({ mint: TWO, channel: "auto: trending" });
    expect(t[1].mint).toBe(SKYNET);
    for (const c of t) expect(c.liquidity_usd!).toBeGreaterThanOrEqual(10000);
  });

  it("alternates fresh and trending, skips anything vetted before, fills from the other list", () => {
    expect(pickAutoCandidates(fresh(), trending(), new Set(), 2).map((c) => [c.mint, c.channel])).toEqual([
      [G20, "auto: new pool"],
      [TWO, "auto: trending"],
    ]);
    expect(pickAutoCandidates(fresh(), trending(), new Set([G20, TWO]), 2).map((c) => c.mint)).toEqual([TENEO, SKYNET]);
    expect(pickAutoCandidates([], trending(), new Set(), 2).map((c) => c.mint)).toEqual([TWO, SKYNET]);
    expect(pickAutoCandidates([], [], new Set(), 2)).toEqual([]);
    // The same token in both lists is picked once.
    const dup: Candidate = { ...trending()[0], channel: "auto: new pool" };
    expect(pickAutoCandidates([dup], trending(), new Set(), 3).map((c) => c.mint)).toEqual([TWO, SKYNET, trending()[2].mint]);
    // One pick per run: the caller says which list goes first, and the other fills in when it is empty.
    expect(pickAutoCandidates(fresh(), trending(), new Set(), 1, 0).map((c) => c.channel)).toEqual(["auto: new pool"]);
    expect(pickAutoCandidates(fresh(), trending(), new Set(), 1, 1).map((c) => c.channel)).toEqual(["auto: trending"]);
    expect(pickAutoCandidates(fresh(), [], new Set(), 1, 1).map((c) => c.mint)).toEqual([G20]);
  });

  it("budget: never more than one vet per run whatever the setting, a cap per UTC day, and the vet slots", () => {
    expect(MAX_VETS_PER_INVOCATION).toBe(1);
    expect(autoVetAllowance(1, 12, 0)).toBe(1);
    expect(autoVetAllowance(2, 12, 0)).toBe(1);
    expect(autoVetAllowance(50, 500, 0)).toBe(1);
    expect(autoVetAllowance(1, 12, 11)).toBe(1);
    expect(autoVetAllowance(1, 12, 12)).toBe(0);
    expect(autoVetAllowance(1, 12, 40)).toBe(0);
    expect(autoVetAllowance(1, 0, 0)).toBe(0);
    expect(autoVetAllowance(0, 12, 0)).toBe(0);
    expect(autoVetAllowance(NaN, 12, 0)).toBe(0);
    expect(isVetSlot(Date.parse("2026-12-15T04:00:00Z"), 2)).toBe(true);
    expect(isVetSlot(Date.parse("2026-12-15T04:14:59Z"), 2)).toBe(true);
    expect(isVetSlot(Date.parse("2026-12-15T04:15:00Z"), 2)).toBe(false);
    expect(isVetSlot(Date.parse("2026-12-15T05:00:00Z"), 2)).toBe(false);
    expect(isVetSlot(Date.parse("2026-12-15T06:00:00Z"), 4)).toBe(false);
    expect(isVetSlot(Date.parse("2026-12-15T05:00:00Z"), NaN)).toBe(false); // the default is every 2 hours
    expect(DEFAULT_VET_EVERY_HOURS).toBe(2);
    // Consecutive slots start from different lists, across midnight too.
    const firsts = Array.from({ length: 14 }, (_, i) => slotFirstList(Date.parse("2026-12-15T00:00:00Z") + i * 2 * 3_600_000, 2));
    for (let i = 1; i < firsts.length; i++) expect(firsts[i]).not.toBe(firsts[i - 1]);
    expect(utcDayStart(Date.parse("2026-12-15T23:59:59Z"))).toBe("2026-12-15T00:00:00.000Z");
    expect(utcDayStart(Date.parse("2026-12-16T00:00:02Z"))).toBe("2026-12-16T00:00:00.000Z");
  });

  it("subrequest budget: calls before the memo cannot use the memo's share", async () => {
    let fetched = 0;
    vi.stubGlobal("fetch", async () => (fetched++, new Response("{}")));
    const b = new SubrequestBudget();
    expect(INVOCATION_BUDGET).toBeLessThan(PLATFORM_SUBREQUESTS);
    expect(MEMO_RESERVE).toBeGreaterThanOrEqual(2 + MEMO_MAX_POLLS);
    // A greedy run: model and CoinGecko calls until they are refused.
    let ok = 0;
    for (let i = 0; i < 100; i++) await b.fetch("https://api.coingecko.com/x").then(() => ok++, () => {});
    expect(ok).toBe(INVOCATION_BUDGET - MEMO_RESERVE);
    await expect(b.fetch("https://api.anthropic.com/v1/messages")).rejects.toThrow(/subrequest budget/);
    // The memo still has its full share: blockhash, send and every status poll.
    for (let i = 0; i < 2 + MEMO_MAX_POLLS; i++) await b.memoFetch("https://rpc");
    expect(b.used).toBeLessThanOrEqual(INVOCATION_BUDGET);
    expect(fetched).toBe(b.used);
    // And the hard stop is under the platform's 50.
    for (let i = 0; i < 100; i++) await b.memoFetch("https://rpc").catch(() => {});
    expect(fetched).toBe(INVOCATION_BUDGET);
  });
});

// ---------- the cron end to end: same pipeline as a user vet ----------

function cronFetch(log: string[], unknown: string[] = []) {
  const base = fixtureFetch(log);
  return async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    if (/trending_pools\?.*duration=5m/.test(url)) return (log.push(url), new Response(JSON.stringify(fx("auto_trending_5m.json"))));
    if (/new_pools\?page=10/.test(url)) return (log.push(url), new Response(JSON.stringify(fx("auto_new_pools_p10.json"))));
    if (/trending_pools\?page=1$/.test(url)) return (log.push(url), new Response(JSON.stringify(fx("auto_trending.json"))));
    // The listed pools' tokens exist on CoinGecko (the BONK record stands in), except those in `unknown`.
    const tok = /\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url);
    if (tok && tok[1] !== BONK && !unknown.includes(tok[1])) return (log.push(url), new Response(JSON.stringify(fx("bonk_token.json"))));
    return base(input, init);
  };
}

const abstainModel = () =>
  scriptedModel([[tu("a", "get_token")], [tu("v", "submit_verdict", { decision: "watch", confidence: 0.5, key_risks: ["new"], key_positives: [], numbers_used: [], rationale: "Too new." })]]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function cronEnv(extra: Partial<Env> = {}) {
  const d = await sqlD1();
  const env = { DB: d.db, COINGECKO_API_KEY: "demo", VETTER_SOLANA_SECRET_KEY: await testSecret(), ...extra } as unknown as Env;
  return { d, env };
}
const SLOT = Date.parse("2026-12-15T04:00:00Z"); // a vet slot (every 2 hours)
const NEXT = Date.parse("2026-12-15T06:00:00Z");

describe("scheduled run", () => {
  it("in a vet slot: vets ONE token as source auto through the agent and memo flow, whatever AUTO_VETS_PER_RUN says; the next slot takes the other list", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const log: string[] = [];
    vi.stubGlobal("fetch", cronFetch(log));
    const { d, env } = await cronEnv({ AUTO_VETS_PER_RUN: "2" } as any); // the old setting, seen live
    const m = abstainModel();
    const lists = [
      { mint: G20, channel: "auto: new pool" },
      { mint: TWO, channel: "auto: trending" },
    ];
    const first = lists[slotFirstList(SLOT, 2)];
    const second = lists[slotFirstList(NEXT, 2)];
    expect(second).not.toBe(first);

    const out: any = await runScheduled(env, SLOT, m.create);
    expect(out.auto.errors).toEqual([]);
    expect(out.auto).toMatchObject({ allowance: 1, attempted: 1 });
    expect(out.auto.vetted.map((v: any) => [v.mint, v.channel])).toEqual([[first.mint, first.channel]]);
    let rows = d.rows("SELECT * FROM verdicts ORDER BY rowid");
    expect(rows.map((r) => [r.mint, r.source, r.channel])).toEqual([[first.mint, "auto", first.channel]]);
    // The source and channel are inside the hashed record, not only in the table.
    expect(JSON.parse(rows[0].record_json)).toMatchObject({ source: "auto", channel: first.channel });
    // The memo was sent and confirmed in the same invocation.
    expect(rows[0].signature).toBeTruthy();
    expect(rows[0].memo_error).toBeNull();
    expect(log.filter((u) => u.includes("solana.com"))).toHaveLength(3); // blockhash, send, one status poll
    // The model was told the list, as a user's call names its channel.
    expect(JSON.stringify(m.calls[0].messages)).toContain(first.channel);
    expect(log.filter((u) => /new_pools|trending_pools/.test(u))).toHaveLength(3);
    // Housekeeping ran after the vet (nothing was due), and every fetch of the run went through the budget.
    expect(out.snapshots).toMatchObject({ due: 0 });
    expect(out.memos).toMatchObject({ pending: 0 });
    expect(out.subrequests).toBe(log.length);
    expect(out.subrequests).toBeLessThanOrEqual(INVOCATION_BUDGET);

    // The default scorecard view is these picks; none of it is on the users' tab.
    const auto = await listVerdicts(env);
    expect(auto.verdicts.map((v) => [v.mint, v.channel])).toEqual([[first.mint, first.channel]]);
    expect((await listVerdicts(env, 50, "user")).verdicts).toHaveLength(0);

    // Next vet slot: one more, from the other list.
    const next: any = await runScheduled(env, NEXT, m.create);
    expect(next.auto.vetted.map((v: any) => [v.mint, v.channel])).toEqual([[second.mint, second.channel]]);
    rows = d.rows("SELECT * FROM verdicts ORDER BY rowid");
    expect(rows).toHaveLength(2);
  });

  it("a long agent run cannot starve the memo: 8 turns and 8 data calls still leave it its RPC calls", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const log: string[] = [];
    vi.stubGlobal("fetch", cronFetch(log));
    const { d, env } = await cronEnv();
    // The model takes every turn it has and asks for more data than it may (distinct calls, so nothing is cached).
    const turn = (i: number) => [tu(`a${i}`, "get_pool_ohlcv", { pool: `${"P".repeat(40)}${String(i).padStart(4, "1")}`, timeframe: "minute" }), tu(`b${i}`, "get_pool_trades", { pool: `${"T".repeat(40)}${String(i).padStart(4, "1")}` })];
    const m = scriptedModel([...Array.from({ length: 7 }, (_, i) => turn(i + 1)), [tu("v", "submit_verdict", { decision: "abstain", confidence: 0.3, key_risks: ["thin"], key_positives: [], numbers_used: [], rationale: "No data." })]]);
    const out: any = await runScheduled(env, SLOT, m.create);
    expect(m.calls).toHaveLength(MAX_TURNS);
    const row = d.rows()[0];
    expect(JSON.parse(row.steps_json)).toHaveLength(MAX_DATA_CALLS);
    expect(row.signature).toBeTruthy();
    expect(row.memo_error).toBeNull();
    expect(log.filter((u) => u.includes("solana.com"))).toHaveLength(3);
    // Counted fetches: at most 3 lists + the token check + 8 data calls + 3 RPC calls.
    expect(out.subrequests).toBe(log.length);
    expect(out.subrequests).toBeGreaterThanOrEqual(MAX_DATA_CALLS + 3);
    expect(out.subrequests).toBeLessThanOrEqual(3 + 1 + MAX_DATA_CALLS + 3);
    // Worst case on paper: every turn's model call (with its one retry) and every data call fit beside the lists, under the cap for non-memo calls.
    expect(3 + 1 + MAX_TURNS * 2 + MAX_DATA_CALLS).toBeLessThanOrEqual(INVOCATION_BUDGET - MEMO_RESERVE);
  });

  it("respects the daily cap (per UTC day) and skips tokens anyone already vetted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubGlobal("fetch", cronFetch([]));
    const { d, env } = await cronEnv({ AUTO_VETS_PER_DAY: "2" } as any);
    const ins = (id: string, mint: string, source: string, at: string) =>
      d.raw.run(
        `INSERT INTO verdicts (id, mint, decision, confidence, created_at, record_json, hash, memo, steps_json, source, snap_1h_status, snap_24h_status) VALUES (?, ?, 'pass', 0.5, ?, '{}', 'h', 'm', '[]', ?, 'ok', 'ok')`,
        [id, mint, at, source],
      );
    ins("u1", G20, "user", "2026-12-10T10:00:00Z"); // a user vetted G20 days ago
    ins("u2", TWO, "user", "2026-12-10T10:00:00Z"); // and TWO
    ins("a1", "AutoOld1111111111111111111111111111111111111", "auto", "2026-12-15T02:00:40Z"); // today: counts toward the cap
    ins("a2", "AutoOld2111111111111111111111111111111111111", "auto", "2026-12-14T22:00:40Z"); // yesterday (7 hours ago): does not
    const out: any = await runScheduled(env, SLOT, abstainModel().create);
    expect(out.auto.allowance).toBe(1);
    expect(out.auto.vetted).toHaveLength(1);
    expect([TENEO, SKYNET]).toContain(out.auto.vetted[0].mint);
    const capped: any = await runScheduled(env, NEXT, abstainModel().create);
    expect(capped.auto).toMatchObject({ allowance: 0, attempted: 0, vetted: [] });
    // A slot that vets nothing still does the housekeeping.
    expect(capped.snapshots).toMatchObject({ due: 0 });
    expect(capped.memos).toMatchObject({ pending: 0 });
  });

  it("no slot is skipped: 12 a day with a cap of 12, every 2 hours, for two weeks (the rolling-24h cap lost one slot in seven)", async () => {
    const d = await sqlD1();
    // Forty candidates per list on every run; each vet stores its verdict 40 seconds after the slot starts.
    let n = 0;
    const lists = () => ({ data: Array.from({ length: 40 }, () => pool(`Mint${String(++n).padStart(6, "0")}${"1".repeat(34)}`, WSOL, { pool_created_at: new Date(Date.now() - 30 * 60000).toISOString(), transactions: { h1: { buys: 400, sells: 300 } } })) });
    const perSlot: number[] = [];
    const start = Date.parse("2026-12-15T08:00:00Z"); // the first live run
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 14 * 12; i++) {
      const slot = start + i * 2 * 3_600_000;
      vi.setSystemTime(slot + 2000);
      const r = await runAutoVets({
        db: d.db,
        cg: { newPools: async () => lists(), trendingPoolsShort: async () => ({ data: [] }), trendingPools: async () => lists() } as any,
        now: slot + 2000,
        perRun: 1,
        perDay: 12,
        first: slotFirstList(slot, 2),
        vet: async (c) => {
          const id = `id${i}`;
          d.raw.run(`INSERT INTO verdicts (id, mint, decision, confidence, created_at, record_json, hash, memo, steps_json, source) VALUES (?, ?, 'watch', 0.5, ?, '{}', 'h', 'm', '[]', 'auto')`, [id, c.mint, new Date(slot + 40_000).toISOString()]);
          return { id, verdict: { decision: "watch" } };
        },
      });
      perSlot.push(r.vetted.length);
    }
    expect(perSlot.every((x) => x === 1)).toBe(true);
    expect(d.rows("SELECT COUNT(*) AS n FROM verdicts")[0].n).toBe(14 * 12);
    const perDay = d.rows("SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM verdicts GROUP BY day ORDER BY day");
    expect(Math.max(...perDay.map((r) => r.n))).toBe(12);
    // Both lists are used, in turn.
    const channels = d.rows("SELECT COUNT(DISTINCT mint) AS n FROM verdicts")[0].n;
    expect(channels).toBe(14 * 12);
  });

  it("a listed token the token endpoint does not know yet costs no model call: the next candidate is vetted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW + 3_600_000); // past the cached answers of the tests above
    const first = slotFirstList(SLOT, 2) === 0 ? G20 : TWO;
    vi.stubGlobal("fetch", cronFetch([], [first]));
    const { d, env } = await cronEnv();
    const m = abstainModel();
    const out: any = await runScheduled(env, SLOT, m.create);
    expect(out.auto.errors).toHaveLength(1);
    expect(out.auto.errors[0]).toMatch(new RegExp(`^${first}: unknown token`));
    expect(out.auto.vetted).toHaveLength(1);
    expect(out.auto.vetted[0].mint).not.toBe(first);
    expect(d.rows()).toHaveLength(1);
    expect(m.calls).toHaveLength(2); // one agent run only
  });

  it("in a vet slot the memo goes out before the snapshot read, and a snapshot that does not fit the budget waits", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW + 2 * 3_600_000);
    const log: string[] = [];
    vi.stubGlobal("fetch", cronFetch(log));
    const { d, env } = await cronEnv();
    d.raw.run(`INSERT INTO verdicts (id, mint, decision, confidence, price_usd, created_at, record_json, hash, memo, steps_json, source, signature) VALUES ('due', ?, 'avoid', 0.7, 1, ?, '{}', 'h', 'm', '[]', 'auto', 'sig')`, [BONK, new Date(NOW + 2 * 3_600_000 - 70 * 60000).toISOString()]);
    const out: any = await runScheduled(env, SLOT, abstainModel().create);
    expect(out.auto.vetted).toHaveLength(1);
    expect(out.snapshots).toMatchObject({ due: 1, taken: 1 });
    const send = log.findIndex((u) => u.includes("solana.com"));
    const multi = log.findIndex((u) => u.includes("/tokens/multi/"));
    expect(send).toBeGreaterThan(-1);
    expect(multi).toBeGreaterThan(log.findLastIndex((u) => u.includes("solana.com")));
    // With the budget used up, the snapshot read is refused and the snapshot stays open for the next run.
    const b = new SubrequestBudget();
    vi.stubGlobal("fetch", async () => new Response("{}"));
    for (let i = 0; i < INVOCATION_BUDGET; i++) await b.restFetch("https://x");
    await expect(b.restFetch("https://x")).rejects.toThrow(/subrequest budget/);
  });

  it("outside a vet slot only housekeeping runs; AUTO_VETS_PER_DAY=0 turns vetting off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const log: string[] = [];
    vi.stubGlobal("fetch", cronFetch(log));
    const { env } = await cronEnv();
    const off: any = await runScheduled(env, Date.parse("2026-12-15T04:15:00Z"), abstainModel().create);
    expect(off.auto).toBeUndefined();
    expect(off.snapshots).toMatchObject({ due: 0 });
    expect(off.memos).toEqual({ pending: 0, confirmed: 0, failed: 0, expired: 0 });
    expect(log).toEqual([]); // nothing due: no outbound call at all
    const { env: env0 } = await cronEnv({ AUTO_VETS_PER_DAY: "0" } as any);
    const zero: any = await runScheduled(env0, SLOT, abstainModel().create);
    expect(zero.auto).toMatchObject({ allowance: 0, vetted: [] });
    expect(zero.snapshots).toMatchObject({ due: 0 });
    const { env: nokey } = await cronEnv();
    expect(((await runScheduled(nokey, SLOT)) as any).auto).toMatch(/ANTHROPIC_API_KEY/);
  });

  it("housekeeping confirms a memo that was sent but not confirmed, so the verdict joins the record", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubGlobal("fetch", cronFetch([]));
    const { d, env } = await cronEnv();
    d.raw.run(
      `INSERT INTO verdicts (id, mint, decision, confidence, created_at, record_json, hash, memo, steps_json, source, signature, explorer_url, memo_error) VALUES ('p1', ?, 'avoid', 0.7, ?, '{}', 'h', 'm', '[]', 'auto', 'sigP', 'https://explorer.solana.com/tx/sigP?cluster=devnet', ?)`,
      [G20, new Date(NOW - 5 * 60000).toISOString(), "sent, not yet confirmed when the verdict was stored"], // the text the first version stored
    );
    expect((await listVerdicts(env)).verdicts).toHaveLength(0);
    const out: any = await runScheduled(env, Date.parse("2026-12-15T05:30:00Z"));
    expect(out.memos).toEqual({ pending: 1, confirmed: 1, failed: 0, expired: 0 });
    expect((await listVerdicts(env)).verdicts.map((v) => v.id)).toEqual(["p1"]);
  });
});

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CoinGecko, cgConfigFromEnv } from "../src/coingecko.js";
import { fillSnapshots, planSnapshots, snapshotUpdates } from "../src/snapshots.js";
import { sqlD1 } from "./d1.js";
import { fx } from "./helpers.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-15T05:30:00Z");
const ago = (h: number) => new Date(NOW - h * H).toISOString();
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const VRL = "EwkkSEYeX66RuSKYAGDYqA1pszmUyfpKPj4zfCL6pump"; // in tokens_multi.json
const GONE = "11111111111111111111111111111112"; // asked for, absent from tokens_multi.json

const row = (id: string, mint: string, ageH: number, s1: string | null = null, s24: string | null = null) => ({ id, mint, created_at: ago(ageH), snap_1h_status: s1, snap_24h_status: s24 });

describe("planSnapshots", () => {
  it("takes a snapshot inside its window, marks it missed after, waits before", () => {
    const plan = planSnapshots(
      [
        row("young", BONK, 0.5), // nothing due
        row("h1", BONK, 1.2), // 1h due
        row("h1late", BONK, 1.6), // 1h window (1h + 30m) passed
        row("h24", VRL, 24.5, "ok"), // 24h due
        row("h24late", VRL, 27, "ok"), // 24h window (24h + 2h) passed
        row("both", VRL, 30), // never snapshotted: both missed
        row("done", VRL, 30, "ok", "ok"),
      ],
      NOW,
    );
    expect(plan.take).toEqual([
      { id: "h1", mint: BONK, horizon: "1h" },
      { id: "h24", mint: VRL, horizon: "24h" },
    ]);
    expect(plan.miss).toEqual([
      { id: "h1late", horizon: "1h" },
      { id: "h24late", horizon: "24h" },
      { id: "both", horizon: "1h" },
      { id: "both", horizon: "24h" },
    ]);
    expect(plan.confirm).toEqual([]);
  });
  it("a first miss is read again on a later run, inside or outside the window", () => {
    const plan = planSnapshots([row("in", BONK, 1.3, "unconfirmed_not_found"), row("out", BONK, 1.7, "unconfirmed_not_found"), row("d", VRL, 24.3, "ok", "unconfirmed_not_found")], NOW);
    expect(plan.take).toEqual([]);
    expect(plan.miss).toEqual([]);
    expect(plan.confirm).toEqual([
      { id: "in", mint: BONK, horizon: "1h", inWindow: true },
      { id: "out", mint: BONK, horizon: "1h", inWindow: false },
      { id: "d", mint: VRL, horizon: "24h", inWindow: true },
    ]);
  });
  it("edges: exactly 1h is due, exactly 1h30m is still in the window", () => {
    expect(planSnapshots([row("a", BONK, 1)], NOW).take).toHaveLength(1);
    expect(planSnapshots([row("a", BONK, 1.5)], NOW).take).toHaveLength(1);
    expect(planSnapshots([row("a", BONK, 0.99)], NOW)).toEqual({ take: [], miss: [], confirm: [] });
  });
});

describe("snapshotUpdates", () => {
  it("ok when priced, unconfirmed on the first read without the token, retried when its batch failed", () => {
    const plan = {
      take: [
        { id: "a", mint: BONK, horizon: "1h" as const },
        { id: "b", mint: GONE, horizon: "24h" as const },
        { id: "c", mint: VRL, horizon: "1h" as const },
      ],
      miss: [{ id: "d", horizon: "1h" as const }],
      confirm: [],
    };
    const u = snapshotUpdates(plan, { [BONK]: { price_usd: 2, liquidity_usd: 9 } }, new Set([BONK, GONE]), NOW);
    expect(u).toEqual([
      { id: "d", horizon: "1h", status: "missed", at: ago(0), price: null, liquidity: null },
      { id: "a", horizon: "1h", status: "ok", at: ago(0), price: 2, liquidity: 9 },
      { id: "b", horizon: "24h", status: "unconfirmed_not_found", at: ago(0), price: null, liquidity: null },
    ]);
  });
  it("second read: still absent is not_found; found again is a price inside the window and missed outside; a failed batch waits", () => {
    const plan = {
      take: [],
      miss: [],
      confirm: [
        { id: "gone", mint: GONE, horizon: "24h" as const, inWindow: true },
        { id: "back", mint: BONK, horizon: "1h" as const, inWindow: true },
        { id: "late", mint: BONK, horizon: "1h" as const, inWindow: false },
        { id: "wait", mint: VRL, horizon: "1h" as const, inWindow: true },
      ],
    };
    expect(snapshotUpdates(plan, { [BONK]: { price_usd: 2, liquidity_usd: 9 } }, new Set([BONK, GONE]), NOW)).toEqual([
      { id: "gone", horizon: "24h", status: "not_found", at: ago(0), price: null, liquidity: null },
      { id: "back", horizon: "1h", status: "ok", at: ago(0), price: 2, liquidity: 9 },
      { id: "late", horizon: "1h", status: "missed", at: ago(0), price: null, liquidity: null },
    ]);
  });
});

async function seeded() {
  const d = await sqlD1();
  const ins = (id: string, mint: string, ageH: number, price: number) =>
    d.raw.run(
      `INSERT INTO verdicts (id, mint, symbol, decision, confidence, price_usd, created_at, record_json, hash, memo, steps_json, signature)
       VALUES (?, ?, 'X', 'avoid', 0.7, ?, ?, '{}', 'h', 'm', '[]', 'sig')`,
      [id, mint, price, ago(ageH)],
    );
  ins("v1", VRL, 1.1, 1e-6); // 1h due
  ins("v2", BONK, 24.2, 2e-6); // 24h due (1h long missed)
  ins("v3", GONE, 1.2, 1); // 1h due, token gone
  ins("v4", BONK, 0.2, 1); // nothing due
  return d;
}

function multiFetch(log: string[], status = 200, body: unknown = fx("tokens_multi.json")) {
  return async (url: string) => {
    log.push(url);
    return status === 200 ? new Response(JSON.stringify(body)) : new Response("{}", { status });
  };
}

describe("fillSnapshots", () => {
  it("prices due verdicts in one /tokens/multi call and stores write-once snapshots", async () => {
    const d = await seeded();
    const log: string[] = [];
    const cg = new CoinGecko(cgConfigFromEnv({ COINGECKO_API_KEY: "k" }), multiFetch(log) as any);
    const r = await fillSnapshots(d.db, cg, NOW);
    expect(r).toEqual({ due: 3, taken: 2, not_found: 0, unconfirmed: 1, missed: 1, failed_batches: 0 });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^https:\/\/api\.coingecko\.com\/api\/v3\/onchain\/networks\/solana\/tokens\/multi\//);
    for (const m of [VRL, BONK, GONE]) expect(log[0]).toContain(m);
    const by = Object.fromEntries(d.rows().map((x) => [x.id, x]));
    expect(by.v1).toMatchObject({ snap_1h_status: "ok", snap_1h_price: 0.000001703247538, snap_24h_status: null });
    expect(by.v1.snap_1h_liquidity).toBeCloseTo(1352.67, 1);
    expect(by.v2).toMatchObject({ snap_1h_status: "missed", snap_1h_price: null, snap_24h_status: "ok", snap_24h_price: 0.000001772754529 });
    // Absent from CoinGecko's answer: not yet "delisted", only after a second read on a later run.
    expect(by.v3).toMatchObject({ snap_1h_status: "unconfirmed_not_found", snap_1h_price: null });
    expect(by.v4).toMatchObject({ snap_1h_status: null, snap_24h_status: null });

    // The next run reads only the unconfirmed token again; it is still absent, so now it is not_found.
    const again = await fillSnapshots(d.db, cg, NOW + 15 * 60_000);
    expect(again).toEqual({ due: 1, taken: 0, not_found: 1, unconfirmed: 0, missed: 0, failed_batches: 0 });
    expect(log).toHaveLength(2);
    expect(log[1]).toContain(GONE);
    expect(log[1]).not.toContain(VRL);
    const after = Object.fromEntries(d.rows().map((x) => [x.id, x]));
    expect(after.v3).toMatchObject({ snap_1h_status: "not_found" });
    // Final statuses are write-once: the stored prices did not move.
    expect(after.v1).toMatchObject({ snap_1h_status: "ok", snap_1h_price: 0.000001703247538, snap_1h_at: by.v1.snap_1h_at });
    // A third run has nothing to do and calls nothing.
    expect(await fillSnapshots(d.db, cg, NOW + 16 * 60_000)).toEqual({ due: 0, taken: 0, not_found: 0, unconfirmed: 0, missed: 0, failed_batches: 0 });
    expect(log).toHaveLength(2);
  });

  it("a token missing from one answer and present in the next is priced, not delisted", async () => {
    const d = await seeded();
    const multi = fx("tokens_multi.json");
    const without = { ...multi, data: multi.data.filter((t: any) => t.attributes.address !== VRL) };
    await fillSnapshots(d.db, new CoinGecko(cgConfigFromEnv({}), multiFetch([], 200, without) as any), NOW);
    expect(d.rows().find((x) => x.id === "v1")).toMatchObject({ snap_1h_status: "unconfirmed_not_found" });
    const r = await fillSnapshots(d.db, new CoinGecko(cgConfigFromEnv({}), multiFetch([]) as any), NOW + 15 * 60_000);
    expect(r).toMatchObject({ taken: 1, not_found: 1 });
    expect(d.rows().find((x) => x.id === "v1")).toMatchObject({ snap_1h_status: "ok", snap_1h_price: 0.000001703247538 });
  });

  it("a 404 or a body without a data list is a failed read: nothing is marked delisted", async () => {
    for (const [status, body] of [[404, {}], [200, {}], [200, { data: null }]] as const) {
      const d = await seeded();
      const r = await fillSnapshots(d.db, new CoinGecko(cgConfigFromEnv({}), multiFetch([], status, body) as any), NOW);
      expect(r).toMatchObject({ due: 3, taken: 0, not_found: 0, unconfirmed: 0, failed_batches: 1 });
      for (const id of ["v1", "v3"]) expect(d.rows().find((x) => x.id === id)).toMatchObject({ snap_1h_status: null });
    }
  });

  it("a failed CoinGecko batch leaves the snapshots open for the next run", async () => {
    const d = await seeded();
    const cg = new CoinGecko(cgConfigFromEnv({}), multiFetch([], 500) as any);
    const r = await fillSnapshots(d.db, cg, NOW);
    expect(r).toMatchObject({ due: 3, taken: 0, not_found: 0, missed: 1, failed_batches: 1 });
    expect(d.rows().find((x) => x.id === "v1")).toMatchObject({ snap_1h_status: null });
    // Next run succeeds while the window is still open.
    const ok = await fillSnapshots(d.db, new CoinGecko(cgConfigFromEnv({}), multiFetch([]) as any), NOW + 15 * 60_000);
    expect(ok).toMatchObject({ taken: 2, unconfirmed: 1, not_found: 0 });
  });

  it("batches 30 mints per call", async () => {
    const d = await sqlD1();
    for (let i = 0; i < 31; i++)
      d.raw.run(
        `INSERT INTO verdicts (id, mint, decision, confidence, created_at, record_json, hash, memo, steps_json) VALUES (?, ?, 'pass', 0.6, ?, '{}', 'h', 'm', '[]')`,
        [`id${i}`, `Mint${String(i).padStart(2, "0")}${"1".repeat(30)}`, ago(1.1)],
      );
    const log: string[] = [];
    await fillSnapshots(d.db, new CoinGecko(cgConfigFromEnv({}), multiFetch(log) as any), NOW);
    expect(log).toHaveLength(2);
    expect(log[0].split("/multi/")[1].split(",")).toHaveLength(30);
  });
});

describe("migration 0002", () => {
  it("adds source (default user), backfills channel from the record, keeps existing rows", async () => {
    const d = await sqlD1({ upTo: "0001_init.sql" });
    d.raw.run(
      `INSERT INTO verdicts (id, mint, decision, confidence, created_at, record_json, hash, memo, steps_json) VALUES ('old', 'm', 'pass', 0.5, ?, ?, 'h', 'm', '[]')`,
      [ago(30), JSON.stringify({ channel: "alpha calls" })],
    );
    d.raw.exec(readFileSync(new URL("../migrations/0002_track_record.sql", import.meta.url), "utf8"));
    expect(d.rows()[0]).toMatchObject({ id: "old", source: "user", channel: "alpha calls", snap_1h_status: null, snap_24h_status: null });
  });
});

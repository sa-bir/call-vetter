import { describe, expect, it } from "vitest";
import { infoFacts, poolsFacts, tokenFacts } from "../src/coingecko.js";
import { checkVerdict, collectNumbers, extractTextNumbers, isProvenanced, isTextNumberProvenanced, numbersFor, parseVerdict, toolNamed, type GuardFacts, type ToolFacts } from "../src/verdict.js";
import { BONK, NEW_MINT, fx } from "./helpers.js";

const g = (o: Partial<GuardFacts> = {}): GuardFacts => ({
  tokenFound: true,
  securityChecked: true,
  totalLiquidityUsd: 100000,
  mintAuthorityRevoked: true,
  freezeAuthorityRevoked: true,
  honeypot: "no",
  toolErrors: 0,
  toolCalls: 3,
  ...o,
});
const base = {
  decision: "pass",
  confidence: 0.7,
  key_risks: ["r"],
  key_positives: ["p"],
  numbers_used: [{ label: "liquidity", value: 172300, source: "get_token_pools" }],
  rationale: "Fine.",
};
const runs: ToolFacts[] = [
  { tool: "get_token_pools", facts: { pools: [{ liquidity_usd: 172265.8 }] } },
  { tool: "get_token_security", facts: { top10_holders_pct: 40.34, holders_count: 1015200, developer_holding_pct: 0 } },
];
// The recorded CoinGecko responses, as the tools hand them to the model.
const NOW = Date.parse("2026-12-15T05:30:00Z");
const bonkRuns: ToolFacts[] = [
  { tool: "get_token", facts: tokenFacts(BONK, fx("bonk_token.json")) },
  { tool: "get_token_pools", facts: poolsFacts(BONK, fx("bonk_pools.json"), NOW) },
  { tool: "get_token_security", facts: infoFacts(fx("bonk_info.json")) },
];
const newRuns: ToolFacts[] = [
  { tool: "get_token", facts: tokenFacts(NEW_MINT, fx("new_token.json")) },
  { tool: "get_token_pools", facts: poolsFacts(NEW_MINT, fx("new_token_pools.json"), NOW) },
];
const check = (o: any, r = runs, guard = g()) => checkVerdict(parseVerdict({ ...base, ...o }) as any, r, guard);

describe("parseVerdict", () => {
  it("accepts a valid verdict and clamps confidence", () => {
    const v = parseVerdict({ ...base, confidence: 1.4 });
    expect(typeof v).toBe("object");
    expect((v as any).confidence).toBe(1);
    expect((parseVerdict({ ...base, confidence: 70 }) as any).confidence).toBe(0.7);
  });
  it("rejects bad decisions and missing rationale", () => {
    expect(parseVerdict({ ...base, decision: "buy" })).toMatch(/decision/);
    expect(parseVerdict({ ...base, rationale: "" })).toMatch(/rationale/);
    expect(parseVerdict(null)).toMatch(/object/);
  });
});

describe("number check: numbers_used", () => {
  it("collects nested numbers and matches within 1% relative; a returned fraction may be cited as a percent", () => {
    const pool = collectNumbers({ a: [1, { b: 0.403 }], c: "x", d: null });
    expect(pool).toEqual([1, 0.403]);
    expect(isProvenanced(40.3, pool)).toBe(true); // 0.403 cited as 40.3%
    expect(isProvenanced(1.005, pool)).toBe(true);
    expect(isProvenanced(1.02, pool)).toBe(false);
    expect(isProvenanced(2, pool)).toBe(false);
    // Not the other way round: a returned 40.3 does not verify a cited 0.403, and 100x a non-fraction is nothing.
    expect(isProvenanced(0.403, [40.3])).toBe(false);
    expect(isProvenanced(4030, [40.3])).toBe(false);
  });

  it("has no absolute floor: small numbers must match like any other, and 0 only matches 0", () => {
    // BONK's recorded price is 0.00000177586; none of these invented small values may pass.
    const pool = collectNumbers(bonkRuns.map((r) => r.facts));
    expect(pool).toContain(0);
    expect(isProvenanced(0.00000177586, pool)).toBe(true);
    expect(isProvenanced(0.0000017759, pool)).toBe(true); // within 1%
    for (const invented of [0.00000177586 * 3, 1e-9, 3.3e-7, 0.000012, 0.0005, 0.004, 0.0099, -0.005]) expect(isProvenanced(invented, pool), String(invented)).toBe(false);
    expect(isProvenanced(0, pool)).toBe(true);
    expect(isProvenanced(0, [0.004, 12])).toBe(false);
    expect(isProvenanced(0.00001, [0])).toBe(false);
    // The pump.fun fixture too.
    const fresh = collectNumbers(newRuns.map((r) => r.facts));
    for (const invented of [1e-9, 0.000012, 0.0005, 0.0099]) expect(isProvenanced(invented, fresh), String(invented)).toBe(false);
  });

  it("compares a number with the data of the tool named as its source", () => {
    expect(toolNamed("get_token_pools")).toBe("get_token_pools");
    expect(toolNamed("get_token_pools (h1)")).toBe("get_token_pools");
    expect(toolNamed("get_token")).toBe("get_token");
    expect(toolNamed("my notes")).toBeNull();
    expect(numbersFor("get_token_security", runs)).toEqual([40.34, 1015200, 0]);
    expect(numbersFor("", runs)).toHaveLength(4);
    expect(numbersFor("get_pool_trades", runs)).toEqual([]); // named but never called
    // The holder count is real, but it is not a number get_token_pools returned.
    const swapped = check({ numbers_used: [...base.numbers_used, { label: "liquidity", value: 1015200, source: "get_token_pools" }, { label: "top10", value: 40.34, source: "get_token_security" }] });
    expect(swapped.unverified_numbers).toEqual([{ label: "liquidity", value: 1015200, source: "get_token_pools" }]);
    expect(swapped.adjustments.join(" ")).toMatch(/1 cited number\(s\) not found in the data of the tool named as their source/);
    // With no tool named, any tool's data will do.
    expect(check({ numbers_used: [{ label: "holders", value: 1015200, source: "" }] }).unverified_numbers).toEqual([]);
  });
});

describe("number check: figures in the rationale, risks and positives", () => {
  const raws = (t: string) => extractTextNumbers(t).map((n) => n.raw);
  it("extracts figures with $, %, k/M/B, a decimal point or 4+ digits; leaves counts, windows, dates and times", () => {
    expect(extractTextNumbers("Liquidity is $1,250 against a pool FDV of $2,418, down 22.1%.")).toEqual([
      { raw: "$1,250", value: 1250, unit: 10, percent: false },
      { raw: "$2,418", value: 2418, unit: 1, percent: false },
      { raw: "22.1%", value: 22.1, unit: 0.1, percent: true },
    ]);
    expect(extractTextNumbers("FDV is only about $2k; 1.2M holders; volume 300k; price 0.00000178")).toEqual([
      { raw: "$2k", value: 2000, unit: 1000, percent: false },
      { raw: "1.2M", value: 1200000, unit: 100000, percent: false },
      { raw: "300k", value: 300000, unit: 100000, percent: false },
      { raw: "0.00000178", value: 0.00000178, unit: 1e-8, percent: false },
    ]);
    expect(raws("top 10 holders, 3 buys and 2 sells in 24 hours, pool 5m old, h24 volume, m5 window, 24h change")).toEqual([]);
    expect(raws("made 2026-12-15 at 05:18, v1.2, a 10-120 minute pool, 1.5x the median")).toEqual([]);
    expect(raws("holders 1015200 and developer holding 0%")).toEqual(["1015200", "0%"]);
  });

  it("matches at the precision written, by size, and never an invented figure", () => {
    const pool = [0.00774, 1250, 2418, -22.1, 0, 0.31, 172265.8];
    const ok = (t: string) => extractTextNumbers(t).every((n) => isTextNumberProvenanced(n, pool));
    expect(ok("about 0.008 hours old, down 22.1%, liquidity $1,250, FDV $2,418 (about $2k), developer holding 0%")).toBe(true);
    expect(ok("top 3 sellers made 31% of the selling")).toBe(true); // 0.31 returned as a fraction
    expect(ok("liquidity about $172k")).toBe(true);
    expect(ok("liquidity $9,999")).toBe(false);
    expect(ok("down 45%")).toBe(false);
    expect(ok("FDV about $5k")).toBe(false);
    expect(isTextNumberProvenanced(extractTextNumbers("0%")[0], [0.004])).toBe(false);
  });

  it("lists unverified text figures in adjustments and lowers confidence the same way as cited numbers", () => {
    const clean = check({ rationale: "Liquidity near $172k and top 10 holders at 40.34%.", key_risks: ["1015200 holders is a lot to exit"] });
    expect(clean.adjustments).toEqual([]);
    expect(clean.confidence).toBe(0.7);

    const one = check({ rationale: "Liquidity of $172k but 987,654,321 holders." });
    expect(one.decision).toBe("pass");
    expect(one.confidence).toBe(0.6);
    expect(one.adjustments).toEqual(["1 figure(s) in the text not found in the data: 987,654,321", "confidence lowered by 0.10 for 1 unverified number(s)"]);
    // The numbers table is unaffected: it lists numbers_used only.
    expect(one.unverified_numbers).toEqual([]);

    // Risks and positives are read too; the same figure counts once; the cut is capped at 0.30 with cited numbers included.
    const many = check({
      rationale: "Up 55% on $9.9M volume.",
      key_risks: ["down 55% from the high", "top wallet holds 77.7%"],
      key_positives: ["$123,456 locked"],
      numbers_used: [...base.numbers_used, { label: "top10", value: 40.34, source: "get_token_security" }, { label: "x", value: 5, source: "get_token" }],
    });
    expect(many.adjustments).toEqual([
      "1 cited number(s) not found in the data of the tool named as their source",
      "4 figure(s) in the text not found in the data: 55%, $9.9M, 77.7%, $123,456",
      "confidence lowered by 0.30 for 5 unverified number(s)",
    ]);
    expect(many.confidence).toBe(0.4);
    expect(many.decision).toBe("pass");
  });

  it("the recorded live verdict's text passes against the kind of data it cited", () => {
    const facts = [{ tool: "get_token_pools", facts: { pools: [{ age_hours: 0.00774, liquidity_usd: 1250, fdv_usd: 2418, price_change_pct: { h1: -22.1 }, txns: { h1: { buys: 3, sells: 2 } } }] } }, { tool: "get_token_security", facts: { developer_holding_pct: 0 } }];
    const v = check(
      {
        decision: "abstain",
        confidence: 0.6,
        rationale: "The pool is only about 0.008 hours old with 3 buys and 2 sells, and it is already down 22.1%. Liquidity is $1,250 against a pool FDV of $2,418.",
        key_risks: ["Price already down 22.1% on a handful of trades", "FDV is only about $2k, so it is a micro-cap that is extremely volatile"],
        key_positives: ["Developer holding 0%"],
        numbers_used: [{ label: "pool age hours", value: 0.00774, source: "get_token_pools" }],
      },
      facts,
    );
    expect(v.adjustments).toEqual([]);
  });
});

describe("checkVerdict", () => {
  it("keeps a clean verdict", () => {
    const c = check({});
    expect(c.decision).toBe("pass");
    expect(c.adjustments).toEqual([]);
    expect(c.unverified_numbers).toEqual([]);
  });
  it("abstains when most numbers are invented", () => {
    const c = check({ numbers_used: [{ label: "x", value: 999, source: "get_token" }] });
    expect(c.decision).toBe("abstain");
    expect(c.model_decision).toBe("pass");
  });
  it("lowers confidence when a minority of numbers are unverified", () => {
    const c = check({ numbers_used: [...base.numbers_used, { label: "top10", value: 40.34, source: "get_token_security" }, { label: "x", value: 5, source: "get_token" }] });
    expect(c.decision).toBe("pass");
    expect(c.confidence).toBe(0.6);
  });
  it("blocks pass with an active freeze or mint authority, a honeypot flag or thin liquidity", () => {
    expect(check({}, runs, g({ freezeAuthorityRevoked: false })).decision).toBe("watch");
    expect(check({}, runs, g({ mintAuthorityRevoked: false })).adjustments[0]).toMatch(/mint authority is active/);
    expect(check({}, runs, g({ honeypot: "yes" })).decision).toBe("watch");
    expect(check({}, runs, g({ totalLiquidityUsd: 1200 })).decision).toBe("watch");
    expect(check({}, runs, g({ honeypot: "unknown" })).decision).toBe("pass");
  });
  it("pass needs the tools that feed the guards: without their data it becomes watch", () => {
    // The model skipped get_token_security: no authority or honeypot data, so no pass.
    const noSec = check({}, runs, g({ securityChecked: false, freezeAuthorityRevoked: null, mintAuthorityRevoked: null, honeypot: null }));
    expect(noSec.decision).toBe("watch");
    expect(noSec.adjustments[0]).toBe("pass not allowed (get_token_security returned no data): changed to watch");
    // get_token never returned data.
    expect(check({}, runs, g({ tokenFound: null })).adjustments[0]).toMatch(/get_token returned no data/);
    // Liquidity unknown, or an authority CoinGecko does not report.
    expect(check({}, runs, g({ totalLiquidityUsd: null })).adjustments[0]).toMatch(/liquidity unknown/);
    expect(check({}, runs, g({ freezeAuthorityRevoked: null })).adjustments[0]).toMatch(/freeze authority status unknown/);
    // Other decisions are not touched by the pass guards.
    expect(check({ decision: "avoid" }, runs, g({ securityChecked: false })).decision).toBe("avoid");
    expect(check({ decision: "watch" }, runs, g({ tokenFound: null })).decision).toBe("watch");
  });
  it("abstains when CoinGecko does not know the token or all calls failed", () => {
    expect(check({ decision: "avoid" }, runs, g({ tokenFound: false })).decision).toBe("abstain");
    expect(check({}, runs, g({ toolErrors: 3, toolCalls: 3 })).decision).toBe("abstain");
  });
});

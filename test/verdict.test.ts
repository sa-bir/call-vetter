import { describe, expect, it } from "vitest";
import { checkVerdict, collectNumbers, isProvenanced, parseVerdict, type GuardFacts } from "../src/verdict.js";

const g = (o: Partial<GuardFacts> = {}): GuardFacts => ({
  tokenFound: true,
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
const facts = [{ pools: [{ liquidity_usd: 172265.8 }] }, { top10_holders_pct: 40.34 }];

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

describe("provenance", () => {
  it("collects nested numbers and matches within 1%, also ratio<->percent", () => {
    const pool = collectNumbers({ a: [1, { b: 0.403 }], c: "x", d: null });
    expect(pool).toEqual([1, 0.403]);
    expect(isProvenanced(40.3, pool)).toBe(true);
    expect(isProvenanced(1.005, pool)).toBe(true);
    expect(isProvenanced(2, pool)).toBe(false);
  });
});

describe("checkVerdict", () => {
  it("keeps a clean verdict", () => {
    const c = checkVerdict(parseVerdict(base) as any, facts, g());
    expect(c.decision).toBe("pass");
    expect(c.adjustments).toEqual([]);
    expect(c.unverified_numbers).toEqual([]);
  });
  it("abstains when most numbers are invented", () => {
    const v = parseVerdict({ ...base, numbers_used: [{ label: "x", value: 999, source: "get_token" }] }) as any;
    const c = checkVerdict(v, facts, g());
    expect(c.decision).toBe("abstain");
    expect(c.model_decision).toBe("pass");
  });
  it("lowers confidence when a minority of numbers are unverified", () => {
    const v = parseVerdict({
      ...base,
      numbers_used: [...base.numbers_used, { label: "top10", value: 40.34, source: "get_token_security" }, { label: "x", value: 5, source: "get_token" }],
    }) as any;
    const c = checkVerdict(v, facts, g());
    expect(c.decision).toBe("pass");
    expect(c.confidence).toBe(0.6);
  });
  it("blocks pass with an active freeze authority or thin liquidity", () => {
    expect(checkVerdict(parseVerdict(base) as any, facts, g({ freezeAuthorityRevoked: false })).decision).toBe("watch");
    expect(checkVerdict(parseVerdict(base) as any, facts, g({ totalLiquidityUsd: 1200 })).decision).toBe("watch");
  });
  it("abstains when CoinGecko does not know the token or all calls failed", () => {
    expect(checkVerdict(parseVerdict({ ...base, decision: "avoid" }) as any, facts, g({ tokenFound: false })).decision).toBe("abstain");
    expect(checkVerdict(parseVerdict(base) as any, facts, g({ toolErrors: 3, toolCalls: 3 })).decision).toBe("abstain");
  });
});

import { describe, expect, it } from "vitest";
import { scoreVerdict, summarize } from "../src/scorecard.js";

const s = (decision: string, price_now: number | null, o: any = {}) =>
  scoreVerdict({ decision, price_at: 1, price_now, liquidity_now: 50000, found_now: true, age_hours: 5, ...o });

describe("scoreVerdict", () => {
  it("avoid is right on a 20% drop or liquidity gone, wrong on a 20% rise", () => {
    expect(s("avoid", 0.7).outcome).toBe("right");
    expect(s("avoid", 1.5).outcome).toBe("wrong");
    expect(s("avoid", 1.05).outcome).toBe("flat");
    expect(s("avoid", null, { found_now: false }).outcome).toBe("right");
    expect(s("avoid", 1.5, { liquidity_now: 300 }).outcome).toBe("right");
  });
  it("pass is right on +10%, wrong on -20% or rug", () => {
    expect(s("pass", 1.2).outcome).toBe("right");
    expect(s("pass", 0.5).outcome).toBe("wrong");
    expect(s("pass", 2, { liquidity_now: 10 }).outcome).toBe("wrong");
    expect(s("pass", 1.0).outcome).toBe("flat");
  });
  it("does not score watch/abstain or fresh verdicts", () => {
    expect(s("watch", 2).outcome).toBe("not_scored");
    expect(s("abstain", 2).outcome).toBe("not_scored");
    expect(s("pass", 2, { age_hours: 0.2 }).outcome).toBe("too_early");
    expect(s("pass", 2).return_pct).toBe(100);
  });
  it("summarizes hit rate and abstain rate", () => {
    const rows = [
      { decision: "pass", confidence: 0.8, score: s("pass", 1.2) },
      { decision: "avoid", confidence: 0.6, score: s("avoid", 1.5) },
      { decision: "abstain", confidence: 0, score: s("abstain", 1) },
    ];
    const sum = summarize(rows);
    expect(sum).toMatchObject({ total: 3, right: 1, wrong: 1, hit_rate: 0.5, avg_conf_right: 0.8, avg_conf_wrong: 0.6, abstain_rate: 0.33 });
  });
});

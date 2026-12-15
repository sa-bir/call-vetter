// The verdict the agent must submit, how it is validated, and the checks the code
// applies on top of the model (number provenance and hard guards).

import type Anthropic from "@anthropic-ai/sdk";

export const DECISIONS = ["pass", "watch", "avoid", "abstain"] as const;
export type Decision = (typeof DECISIONS)[number];

export interface NumberUsed {
  label: string;
  value: number;
  source: string; // tool name the number came from
}

export interface Verdict {
  decision: Decision;
  confidence: number;
  key_risks: string[];
  key_positives: string[];
  numbers_used: NumberUsed[];
  rationale: string;
}

export interface CheckedVerdict extends Verdict {
  /** Cited numbers that do not match any value a tool returned. */
  unverified_numbers: NumberUsed[];
  /** Adjustments the code made to the model's verdict, in plain words. */
  adjustments: string[];
  model_decision: Decision;
  model_confidence: number;
}

export const VERDICT_TOOL: Anthropic.Tool = {
  name: "submit_verdict",
  description:
    "Submit the final verdict on the call. Call exactly once, after gathering data. Every number in numbers_used must be copied from a tool result.",
  input_schema: {
    type: "object",
    properties: {
      decision: { type: "string", enum: [...DECISIONS] },
      confidence: { type: "number", description: "0 to 1: probability that the decision is right." },
      key_risks: { type: "array", items: { type: "string" } },
      key_positives: { type: "array", items: { type: "string" } },
      numbers_used: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: "number" },
            source: { type: "string", description: "Name of the tool that returned the number." },
          },
          required: ["label", "value", "source"],
          additionalProperties: false,
        },
      },
      rationale: { type: "string", description: "2-3 sentences." },
    },
    required: ["decision", "confidence", "key_risks", "key_positives", "numbers_used", "rationale"],
    additionalProperties: false,
  },
  strict: true,
};

const strList = (x: unknown, max = 6) =>
  Array.isArray(x) ? x.filter((s) => typeof s === "string" && s.trim()).map((s: string) => s.trim().slice(0, 240)).slice(0, max) : [];

/** Parse and normalise the model's tool input. Returns an error string when it is unusable. */
export function parseVerdict(input: unknown): Verdict | string {
  if (!input || typeof input !== "object") return "verdict is not an object";
  const v = input as Record<string, unknown>;
  if (!DECISIONS.includes(v.decision as Decision)) return `decision must be one of ${DECISIONS.join(", ")}`;
  const c = typeof v.confidence === "number" ? v.confidence : Number(v.confidence);
  if (!Number.isFinite(c)) return "confidence must be a number";
  if (typeof v.rationale !== "string" || !v.rationale.trim()) return "rationale is required";
  const nums: NumberUsed[] = Array.isArray(v.numbers_used)
    ? v.numbers_used
        .filter((n: any) => n && typeof n.label === "string" && Number.isFinite(Number(n.value)))
        .map((n: any) => ({ label: String(n.label).slice(0, 80), value: Number(n.value), source: String(n.source ?? "").slice(0, 40) }))
        .slice(0, 16)
    : [];
  return {
    decision: v.decision as Decision,
    confidence: Math.min(1, Math.max(0, c >= 2 && c <= 100 ? c / 100 : c)),
    key_risks: strList(v.key_risks),
    key_positives: strList(v.key_positives),
    numbers_used: nums,
    rationale: v.rationale.trim().slice(0, 800),
  };
}

/** Every finite number anywhere in the facts the tools returned. */
export function collectNumbers(x: unknown, out: number[] = []): number[] {
  if (typeof x === "number" && Number.isFinite(x)) out.push(x);
  else if (Array.isArray(x)) for (const y of x) collectNumbers(y, out);
  else if (x && typeof x === "object") for (const y of Object.values(x)) collectNumbers(y, out);
  return out;
}

/** A cited number is verified when it is within 1% (or 0.01 absolute) of some returned value, also allowing ratio<->percent. */
export function isProvenanced(value: number, pool: number[]): boolean {
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.01);
  return pool.some((p) => close(value, p) || close(value, p * 100) || close(value * 100, p));
}

export interface GuardFacts {
  tokenFound: boolean | null; // null = get_token never called
  totalLiquidityUsd: number | null;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  honeypot: string | null;
  toolErrors: number;
  toolCalls: number;
}

/**
 * Apply the code's own checks on top of the model:
 *  - no CoinGecko record or no data at all -> abstain
 *  - unverified numbers lower confidence; if most cited numbers are unverified -> abstain
 *  - "pass" is not allowed with an active freeze authority, a honeypot flag, or < $5k liquidity
 */
export function checkVerdict(v: Verdict, facts: unknown[], g: GuardFacts): CheckedVerdict {
  const pool = collectNumbers(facts);
  const unverified = v.numbers_used.filter((n) => !isProvenanced(n.value, pool));
  const adjustments: string[] = [];
  let decision = v.decision;
  let confidence = v.confidence;

  if (g.tokenFound === false && decision !== "abstain") {
    adjustments.push("CoinGecko has no record of this token: changed to abstain");
    decision = "abstain";
  }
  if (g.toolCalls > 0 && g.toolErrors === g.toolCalls && decision !== "abstain") {
    adjustments.push("every data call failed: changed to abstain");
    decision = "abstain";
  }
  if (decision !== "abstain" && v.numbers_used.length === 0) {
    adjustments.push("verdict cites no numbers: changed to abstain");
    decision = "abstain";
  }
  if (unverified.length) {
    if (unverified.length * 2 > v.numbers_used.length && decision !== "abstain") {
      adjustments.push(`${unverified.length} of ${v.numbers_used.length} cited numbers not found in the data: changed to abstain`);
      decision = "abstain";
    } else {
      const cut = Math.min(0.3, 0.1 * unverified.length);
      confidence = Math.max(0, confidence - cut);
      adjustments.push(`${unverified.length} cited number(s) not found in the data: confidence lowered by ${cut.toFixed(2)}`);
    }
  }
  if (decision === "pass") {
    const why: string[] = [];
    if (g.freezeAuthorityRevoked === false) why.push("freeze authority is active");
    if (g.honeypot === "yes") why.push("flagged as a honeypot");
    if (g.totalLiquidityUsd !== null && g.totalLiquidityUsd < 5000) why.push("liquidity under $5k");
    if (why.length) {
      adjustments.push(`pass not allowed (${why.join(", ")}): changed to watch`);
      decision = "watch";
    }
  }
  return {
    ...v,
    decision,
    confidence: Math.round(confidence * 100) / 100,
    unverified_numbers: unverified,
    adjustments,
    model_decision: v.decision,
    model_confidence: v.confidence,
  };
}

export function abstainVerdict(reason: string): Verdict {
  return { decision: "abstain", confidence: 0, key_risks: [reason], key_positives: [], numbers_used: [], rationale: reason };
}

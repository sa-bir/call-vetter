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
  /** numbers_used entries that do not match any value returned by the tool named as their source. */
  unverified_numbers: NumberUsed[];
  /** Adjustments the code made to the model's verdict, in plain words. */
  adjustments: string[];
  model_decision: Decision;
  model_confidence: number;
}

export const VERDICT_TOOL: Anthropic.Tool = {
  name: "submit_verdict",
  description:
    "Submit the final verdict on the call. Call exactly once, after gathering data. Every number in numbers_used must be copied from a tool result, with that tool as its source. Figures written in the rationale, risks and positives must also come from tool results.",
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
            source: { type: "string", description: "Name of the tool that returned the number, e.g. get_token_pools." },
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

/** Relative tolerance of the number check. There is no absolute floor: 0 must be exactly 0. */
export const NUMBER_TOLERANCE = 0.01;

const within = (a: number, b: number, tol = NUMBER_TOLERANCE) => (b === 0 ? a === 0 : Math.abs(a - b) <= Math.abs(b) * tol);

/**
 * A cited number is verified when it is within 1% (relative) of a value the tool returned.
 * A share the tool returned as a fraction (0 to 1) may also be cited as a percent.
 */
export function isProvenanced(value: number, pool: number[]): boolean {
  return pool.some((p) => within(value, p) || (p > 0 && p <= 1 && within(value, p * 100)));
}

/** One tool call's output, as the check sees it. */
export interface ToolFacts {
  tool: string;
  facts: unknown;
}

const TOOL_NAMES = ["get_token_security", "get_token_pools", "get_token", "get_pool_trades", "get_pool_ohlcv", "get_market_context"];

/** The data tool a `source` string names, or null when it names none. Longer names first, so get_token_pools is not read as get_token. */
export function toolNamed(source: string): string | null {
  const s = (source || "").toLowerCase();
  return TOOL_NAMES.find((t) => s.includes(t)) ?? null;
}

/**
 * Numbers a cited value is compared with: those the tool named in `source` returned. When the
 * source names no data tool, every tool's numbers. A named tool that was never called gives [].
 */
export function numbersFor(source: string, runs: ToolFacts[]): number[] {
  const t = toolNamed(source);
  return collectNumbers(runs.filter((r) => !t || r.tool === t).map((r) => r.facts));
}

export interface TextNumber {
  /** The figure as written, e.g. "$2.4k" or "22.1%". */
  raw: string;
  value: number;
  /** Size of the last digit written (500 for "$2.5k"): the figure is matched to that precision. */
  unit: number;
  percent: boolean;
}

/**
 * Figures written in free text (rationale, risks, positives). Checked: anything with a $ sign,
 * a % sign, a k/M/B suffix, a decimal point, or four or more digits. Not checked: plain small
 * counts ("top 10", "3 sellers", "24 hours"), time windows ("5m", "h24"), dates and clock times.
 */
export function extractTextNumbers(text: string): TextNumber[] {
  const out: TextNumber[] = [];
  const re = /(\$\s?)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(\s?%|[kKmMbB](?![A-Za-z0-9]))?/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    const before = text[start - 1] ?? "";
    const after = text[end] ?? "";
    const dollar = !!m[1];
    let suffix = (m[3] || "").trim();
    // Part of a word, an identifier, a version, a date or a clock time: not a figure.
    if (/[A-Za-z0-9_.:]/.test(before)) continue;
    if (before === "-" && /\d/.test(text[start - 2] ?? "")) continue;
    if (/[A-Za-z_:]/.test(after)) continue;
    if (after === "-" && /\d/.test(text[end + 1] ?? "")) continue;
    if (after === "." && /\d/.test(text[end + 1] ?? "")) continue;
    // "5m" is five minutes and "2b" is not a figure; "$5m", "5M", "300k" and "2B" are.
    if (!dollar && (suffix === "m" || suffix === "b")) continue;
    const digits = m[2].replace(/,/g, "");
    const decimals = digits.includes(".") ? digits.length - digits.indexOf(".") - 1 : 0;
    const intDigits = digits.split(".")[0].replace(/^0+/, "").length;
    const percent = suffix === "%";
    if (percent) suffix = "";
    if (!dollar && !percent && !suffix && !decimals && intDigits < 4) continue;
    const mult = suffix ? { k: 1e3, m: 1e6, b: 1e9 }[suffix.toLowerCase() as "k" | "m" | "b"] : 1;
    const value = Number(digits) * mult;
    if (!Number.isFinite(value)) continue;
    const trailingZeros = decimals ? 0 : (/0+$/.exec(digits)?.[0].length ?? 0);
    const unit = (decimals ? 10 ** -decimals : digits === "0" ? 1 : 10 ** trailingZeros) * mult;
    out.push({ raw: m[0].trim(), value, unit, percent });
  }
  return out;
}

/**
 * A figure in the text is verified when some returned value, compared by size (text says
 * "down 22%", the data says -22), is within 1% of it or rounds to it at the precision written
 * (never looser than 25% of the figure). A returned fraction may be written as a percent.
 */
export function isTextNumberProvenanced(n: TextNumber, pool: number[]): boolean {
  if (n.value === 0) return pool.includes(0);
  const tol = Math.min(n.unit / 2, n.value * 0.25) * (1 + 1e-9);
  const close = (p: number) => within(n.value, p) || Math.abs(n.value - p) <= tol;
  return pool.some((x) => {
    const p = Math.abs(x);
    return close(p) || (n.percent && p > 0 && p <= 1 && close(p * 100));
  });
}

export interface GuardFacts {
  tokenFound: boolean | null; // null = get_token never returned data
  /** get_token_security returned data for the token. */
  securityChecked: boolean;
  totalLiquidityUsd: number | null;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  honeypot: string | null;
  toolErrors: number;
  toolCalls: number;
}

/** "pass" needs at least this much liquidity across the token's pools. */
export const PASS_MIN_LIQUIDITY_USD = 5000;

/**
 * Apply the code's own checks on top of the model:
 *  - no CoinGecko record or no data at all -> abstain
 *  - each number in numbers_used must match the data of the tool it names; unverified ones lower
 *    confidence, and if most are unverified -> abstain
 *  - figures written in the rationale, risks and positives get the same check against all the
 *    data; unverified ones are listed and lower confidence the same way
 *  - "pass" needs get_token and get_token_security data, both authorities revoked, no honeypot
 *    flag and at least $5k liquidity; otherwise it becomes "watch"
 */
export function checkVerdict(v: Verdict, runs: ToolFacts[], g: GuardFacts): CheckedVerdict {
  const unverified = v.numbers_used.filter((n) => !isProvenanced(n.value, numbersFor(n.source, runs)));
  const all = collectNumbers(runs.map((r) => r.facts));
  const seen = new Set<string>();
  const textBad = [v.rationale, ...v.key_risks, ...v.key_positives]
    .flatMap(extractTextNumbers)
    .filter((n) => !isTextNumberProvenanced(n, all))
    .filter((n) => (seen.has(n.raw) ? false : (seen.add(n.raw), true)));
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
  let flagged = 0;
  if (unverified.length) {
    if (unverified.length * 2 > v.numbers_used.length && decision !== "abstain") {
      adjustments.push(`${unverified.length} of ${v.numbers_used.length} cited numbers not found in the data of the tool named as their source: changed to abstain`);
      decision = "abstain";
    } else {
      flagged += unverified.length;
      adjustments.push(`${unverified.length} cited number(s) not found in the data of the tool named as their source`);
    }
  }
  if (textBad.length) {
    flagged += textBad.length;
    adjustments.push(`${textBad.length} figure(s) in the text not found in the data: ${textBad.slice(0, 6).map((n) => n.raw).join(", ")}`);
  }
  if (flagged) {
    const cut = Math.min(0.3, 0.1 * flagged);
    confidence = Math.max(0, confidence - cut);
    adjustments.push(`confidence lowered by ${cut.toFixed(2)} for ${flagged} unverified number(s)`);
  }
  if (decision === "pass") {
    const why: string[] = [];
    if (g.tokenFound !== true) why.push("get_token returned no data");
    if (!g.securityChecked) why.push("get_token_security returned no data");
    else {
      if (g.freezeAuthorityRevoked !== true) why.push(g.freezeAuthorityRevoked === false ? "freeze authority is active" : "freeze authority status unknown");
      if (g.mintAuthorityRevoked !== true) why.push(g.mintAuthorityRevoked === false ? "mint authority is active" : "mint authority status unknown");
      if (g.honeypot === "yes") why.push("flagged as a honeypot");
    }
    if (g.totalLiquidityUsd === null) why.push("liquidity unknown");
    else if (g.totalLiquidityUsd < PASS_MIN_LIQUIDITY_USD) why.push("liquidity under $5k");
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

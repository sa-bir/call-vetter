// What gets pre-registered on Solana: a short memo that commits to the full verdict
// record by SHA-256, so the record shown later cannot be edited without the hash breaking.

export interface VerdictRecord {
  v: 1;
  id: string;
  mint: string;
  symbol: string | null;
  decision: string;
  confidence: number;
  price_usd: number | null;
  /** Liquidity across the token's pools at verdict time. Absent in records made before it existed. */
  liquidity_usd?: number | null;
  /** False when CoinGecko had no record of the token at verdict time. Absent in older records. */
  token_found?: boolean | null;
  created_at: string; // ISO time the verdict was made
  /** The model that answered, as the API reported it. */
  model: string;
  data_source: string;
  rationale: string;
  key_risks: string[];
  key_positives: string[];
  numbers_used: { label: string; value: number; source: string }[];
  adjustments: string[];
  /** Cited numbers the code could not find in the data. */
  unverified_numbers: { label: string; value: number; source: string }[];
  /** What the model said before the code checks. */
  model_decision: string;
  model_confidence: number;
  /** The list an auto pick came from. Always null for user verdicts: a caller's channel text is never stored. */
  channel: string | null;
  /**
   * SHA-256 of the canonical JSON of the tool outputs the numbers were checked against (the
   * `facts` list served with the verdict). Absent in records made before it existed.
   */
  facts_sha256?: string;
  /** "user" (API, MCP, web) or "auto" (picked by the scheduled job). Absent in records made before it existed. */
  source?: "user" | "auto";
}

/** JSON with object keys sorted at every level, so the same record always hashes the same. */
export function canonicalJson(x: unknown): string {
  if (x === null || typeof x !== "object") return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(",")}]`;
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function recordHash(r: VerdictRecord): Promise<string> {
  return sha256Hex(canonicalJson(r));
}

/**
 * Memo text, e.g.
 *   callvetter:v1 avoid c=0.72 mint=DezX...B263 t=1765778400 p=0.00000178 h=9f2c...(64 hex)
 * Well under the memo program's practical limit (~566 bytes).
 */
export function memoText(r: VerdictRecord, hash: string): string {
  const t = Math.floor(Date.parse(r.created_at) / 1000);
  const p = r.price_usd === null ? "na" : String(Number(r.price_usd.toPrecision(6)));
  return `callvetter:v1 ${r.decision} c=${r.confidence.toFixed(2)} mint=${r.mint} t=${t} p=${p} h=${hash}`;
}

export interface ParsedMemo {
  decision: string;
  confidence: number;
  mint: string;
  t: number;
  price: number | null;
  hash: string;
}

export function parseMemo(s: string): ParsedMemo | null {
  const m = /callvetter:v1 (\w+) c=([\d.]+) mint=([1-9A-HJ-NP-Za-km-z]{32,44}) t=(\d+) p=(\S+) h=([0-9a-f]{64})/.exec(s);
  if (!m) return null;
  return { decision: m[1], confidence: Number(m[2]), mint: m[3], t: Number(m[4]), price: m[5] === "na" ? null : Number(m[5]), hash: m[6] };
}

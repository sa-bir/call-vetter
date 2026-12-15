// Cloudflare Worker: JSON API + MCP endpoint + static front end (public/).

import Anthropic from "@anthropic-ai/sdk";
import { runAgent, type AgentEvent, type CreateMessage } from "./agent.js";
import { SubrequestBudget, MEMO_MAX_POLLS } from "./budget.js";
import { CoinGecko, cgConfigFromEnv, memoryCache, multiPrices, sig, num, type FetchLike, type JsonCache } from "./coingecko.js";
import { memoText, recordHash, canonicalJson, sha256Hex, type VerdictRecord } from "./memo.js";
import { horizonScore, nowChange, rowSnapshot, summarize, type AtVerdict, type SummaryRow } from "./scorecard.js";
import { fillSnapshots } from "./snapshots.js";
import { DEFAULT_VET_EVERY_HOURS, isVetSlot, runAutoVets, slotFirstList } from "./autovet.js";
import { sendMemo, signerFromSecret, signatureStates, clusterOf, DEFAULT_RPC, MEMO_PENDING } from "./solana.js";
import { isSolanaAddress } from "./tools.js";
import { handleMcp } from "./mcp.js";
import { MEMO_EXPIRED_AFTER_MS, UNKNOWN_TOKEN, USER_VETS_KEY } from "./constants.js";

// Note: this is the Worker's entry module, and the runtime accepts only handlers, functions and
// classes as its named exports. Exported constants live in ./constants.ts.

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  ANTHROPIC_EFFORT?: string;
  ANTHROPIC_FALLBACKS?: string;
  COINGECKO_API_KEY?: string;
  COINGECKO_PRO_API_KEY?: string;
  COINGECKO_BASE_URL?: string;
  VETTER_SOLANA_SECRET_KEY?: string;
  SOLANA_RPC_URL?: string;
  VET_API_TOKEN?: string;
  VET_RATE_LIMIT_PER_HOUR?: string;
  USER_VETS_PER_DAY?: string;
  VET_DEDUPE_MINUTES?: string;
  ALLOWED_ORIGINS?: string;
  AUTO_VETS_PER_RUN?: string;
  AUTO_VETS_PER_DAY?: string;
  AUTO_VET_EVERY_HOURS?: string;
}

type Headers_ = Record<string, string>;
/** Read-only GET endpoints and the read-only MCP tools are open to any origin. What starts a vet (POST /api/vet, MCP vet_call) is not: see originAllowed. */
const PUBLIC_CORS: Headers_ = { "access-control-allow-origin": "*" };
const json = (x: unknown, status = 200, cors: Headers_ = PUBLIC_CORS) =>
  new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json; charset=utf-8", ...cors } });

/**
 * May this request start a vet? Browsers send an Origin header on cross-origin (and same-origin
 * POST) requests; anything else (curl, a bot, an MCP client) sends none. A browser page on
 * another site may not spend its visitors' vets here, so a foreign Origin is refused unless it
 * is listed in ALLOWED_ORIGINS.
 */
export function originAllowed(request: Request, env: Pick<Env, "ALLOWED_ORIGINS">): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  if (origin === new URL(request.url).origin) return true;
  return (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .includes(origin);
}

/** CORS headers for POST /api/vet: the caller's own origin when it is allowed, nothing otherwise. */
export function corsFor(request: Request, env: Pick<Env, "ALLOWED_ORIGINS">): Headers_ {
  const origin = request.headers.get("origin");
  return origin && originAllowed(request, env) ? { "access-control-allow-origin": origin, vary: "origin" } : {};
}

export const CROSS_ORIGIN_REFUSED = () => "cross-origin requests may not start a vet";

// Two layers: an in-isolate map (always works) and the Cache API (shared per colo;
// a no-op on *.workers.dev, so the map is what saves the Demo rate limit there).
const isolateCache = memoryCache();
function workersCache(): JsonCache {
  if (typeof caches === "undefined") return isolateCache; // outside Workers (tests)
  const c = (caches as any).default as Cache;
  return {
    async get(k) {
      const hit = await isolateCache.get(k);
      if (hit !== undefined) return hit;
      const r = await c.match(new Request(k)).catch(() => undefined);
      return r ? r.json() : undefined;
    },
    async put(k, v, ttl) {
      await isolateCache.put(k, v, ttl);
      await c.put(new Request(k), new Response(JSON.stringify(v), { headers: { "cache-control": `max-age=${ttl}` } })).catch(() => {});
    },
  };
}

/**
 * CoinGecko client. `edge: false` (every vet and the cron) uses only the in-isolate cache and
 * the given fetch: Cache API calls would count against the invocation's subrequests, and a vet's
 * fetches go through its SubrequestBudget.
 */
export function coingecko(env: Env, opts: { edge?: boolean; fetchFn?: FetchLike } = {}) {
  return new CoinGecko(cgConfigFromEnv(env), opts.fetchFn || ((u, i) => fetch(u, i)), opts.edge === false ? isolateCache : workersCache());
}

function model(env: Env) {
  return env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
}

// ---------- vet ----------

export type VetSource = "user" | "auto";

export interface VetRequest {
  mint: string;
  /** Passed to the model as untrusted context. Stored and shown only for the vetter's own picks. */
  channel?: string;
  called_at?: string;
  /** Set by the Worker only (the cron uses "auto"); never read from a request body. */
  source?: VetSource;
}

/** confirmed: the memo is on Solana. unconfirmed: sent, not seen confirmed yet (the cron re-checks). none: no memo. */
export type Registration = "confirmed" | "unconfirmed" | "none";

export interface VetResponse {
  id: string;
  mint: string;
  symbol: string | null;
  verdict: VerdictRecord;
  hash: string;
  memo: string;
  signature: string | null;
  explorer_url: string | null;
  memo_error: string | null;
  registration: Registration;
  /** True only when the memo is confirmed on Solana. Only such verdicts are listed and scored. */
  pre_registered: boolean;
  reused?: boolean;
}

export function registrationOf(row: { signature?: string | null; memo_error?: string | null }): Registration {
  if (!row.signature) return "none";
  if (!row.memo_error) return "confirmed";
  return row.memo_error.startsWith(MEMO_PENDING) ? "unconfirmed" : "none";
}

/** SQL for "the memo is confirmed on Solana": the only verdicts the list, the summary and the scores include. */
const REGISTERED_SQL = "signature IS NOT NULL AND memo_error IS NULL";

export function validateVetRequest(body: any): VetRequest | string {
  if (!body || typeof body !== "object") return "body must be JSON";
  const mint = typeof body.mint === "string" ? body.mint.trim() : "";
  if (!isSolanaAddress(mint)) return "mint must be a Solana token address (base58)";
  const out: VetRequest = { mint };
  if (typeof body.channel === "string" && body.channel.trim()) out.channel = body.channel.trim().slice(0, 80);
  if (typeof body.called_at === "string" && Number.isFinite(Date.parse(body.called_at))) out.called_at = new Date(body.called_at).toISOString();
  return out;
}

/**
 * Count one more event for `key` in the window starting at `windowStart` and return the new
 * count. One SQL statement, so two requests arriving together cannot both read the old count.
 */
export async function bumpCounter(db: D1Database, key: string, windowStart: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO rate (key, count, window_start) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate.window_start = excluded.window_start THEN rate.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first<{ count: number }>();
  return Number(row?.count ?? 1);
}

/** Callers with the bearer token (the owner's bot) skip the per-IP limit and the daily user cap. */
function trusted(env: Env, req: Request): boolean {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return !!env.VET_API_TOKEN && token === env.VET_API_TOKEN;
}

const nowSec = () => Math.floor(Date.now() / 1000);

async function ipLimited(env: Env, req: Request): Promise<boolean> {
  const limit = Number(env.VET_RATE_LIMIT_PER_HOUR || 10);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const now = nowSec();
  return (await bumpCounter(env.DB, ip, now - (now % 3600))) > limit;
}

async function dailyCapReached(env: Env): Promise<boolean> {
  const cap = Number(env.USER_VETS_PER_DAY || 60);
  const now = nowSec();
  return (await bumpCounter(env.DB, USER_VETS_KEY, now - (now % 86400))) > cap;
}

async function recentVerdict(env: Env, mint: string): Promise<VetResponse | null> {
  const minutes = Number(env.VET_DEDUPE_MINUTES || 10);
  if (!minutes) return null;
  const since = new Date(Date.now() - minutes * 60000).toISOString();
  const row = await env.DB.prepare("SELECT * FROM verdicts WHERE mint = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1").bind(mint, since).first<any>();
  return row ? { ...rowToResponse(row), reused: true } : null;
}

function rowToResponse(row: any): VetResponse {
  const registration = registrationOf(row);
  return {
    id: row.id,
    mint: row.mint,
    symbol: row.symbol,
    verdict: JSON.parse(row.record_json),
    hash: row.hash,
    memo: row.memo,
    signature: row.signature,
    explorer_url: row.explorer_url,
    memo_error: row.memo_error,
    registration,
    pre_registered: registration === "confirmed",
  };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** The token's CoinGecko record, or a 404/502 error. One cached call; made before any model call. */
async function knownToken(cg: CoinGecko, mint: string): Promise<any> {
  let tok: any;
  try {
    tok = await cg.token(mint);
  } catch (e) {
    throw new HttpError(502, `CoinGecko could not be read (${e instanceof Error ? e.message : String(e)}). Nothing was run or stored.`);
  }
  if (!tok?.data?.attributes) throw new HttpError(404, UNKNOWN_TOKEN);
  return tok;
}

/** What a tool step keeps: enough for a reader to redo the number check. Its hash is inside the hashed record. */
export function factsForHash(steps: { tool: string; input: unknown; ok: boolean; facts: unknown }[]) {
  return steps.map((s) => ({ tool: s.tool, input: s.input, ok: s.ok, facts: s.facts }));
}

export interface VetOptions {
  /** Scripted model for tests. */
  create?: CreateMessage;
  /** The invocation's subrequest budget (the cron shares one with its list calls). */
  budget?: SubrequestBudget;
  /** Replaces the wait between memo status polls (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Check the token exists, run the agent, send the memo, store, and only then publish the verdict.
 * Events stream to `emit`. The "verdict" event and the model's own notes ("thinking" events, which
 * may state the decision in words) are held back until the memo attempt has finished.
 */
export async function vet(env: Env, req: VetRequest, emit: (e: AgentEvent | Record<string, unknown>) => Promise<void> | void, opts: VetOptions = {}): Promise<VetResponse> {
  if (!env.ANTHROPIC_API_KEY && !opts.create) throw new HttpError(502, "ANTHROPIC_API_KEY is not set");
  const budget = opts.budget || new SubrequestBudget();
  const cg = coingecko(env, { edge: false, fetchFn: budget.fetch });
  // One cheap CoinGecko call before any model call: an address CoinGecko does not know costs nothing more.
  const tok = await knownToken(cg, req.mint);
  const create: CreateMessage =
    opts.create ||
    ((p) => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, fetch: budget.fetch as any }).beta.messages.create(p as any) as any);
  const held: AgentEvent[] = [];
  const result = await runAgent(
    create,
    cg,
    { mint: req.mint, channel: req.channel, calledAt: req.called_at },
    { model: model(env), effort: env.ANTHROPIC_EFFORT || "medium", useFallbacks: env.ANTHROPIC_FALLBACKS !== "off" },
    (e) => {
      // Tool calls and their results go out live. Anything the model wrote itself waits for the memo.
      if (e.type === "verdict" || e.type === "thinking") held.push(e);
      else return emit(e);
    },
  );
  const v = result.verdict;
  const id = crypto.randomUUID();
  const source: VetSource = req.source ?? "user";
  const a = tok.data.attributes;
  const steps = result.runs.map((r) => ({ tool: r.tool, input: r.input, endpoint: r.endpoint, ok: r.ok, headline: r.headline, ms: r.ms, facts: r.facts }));
  const record: VerdictRecord = {
    v: 1,
    id,
    mint: req.mint,
    symbol: result.symbol ?? a.symbol ?? null,
    decision: v.decision,
    confidence: v.confidence,
    price_usd: result.priceAtVerdict ?? sig(num(a.price_usd), 6),
    liquidity_usd: result.liquidityAtVerdict ?? sig(num(a.total_reserve_in_usd)),
    token_found: true,
    created_at: new Date().toISOString(),
    model: result.model,
    data_source: cg.source,
    rationale: v.rationale,
    key_risks: v.key_risks,
    key_positives: v.key_positives,
    numbers_used: v.numbers_used,
    adjustments: v.adjustments,
    unverified_numbers: v.unverified_numbers,
    model_decision: v.model_decision,
    model_confidence: v.model_confidence,
    // A caller's channel text is context for the model only: never stored, never shown.
    channel: source === "auto" ? (req.channel ?? null) : null,
    facts_sha256: await sha256Hex(canonicalJson(factsForHash(steps))),
    source,
  };
  const hash = await recordHash(record);
  const memo = memoText(record, hash);
  let signature: string | null = null;
  let explorer: string | null = null;
  let memoError: string | null = null;
  // The memo text contains the decision, so it is not in this event.
  await emit({ type: "registering" });
  if (env.VETTER_SOLANA_SECRET_KEY) {
    try {
      const r = await sendMemo({ secretKey: env.VETTER_SOLANA_SECRET_KEY, memo, rpcUrl: env.SOLANA_RPC_URL || DEFAULT_RPC, fetchFn: budget.memoFetch, maxPolls: MEMO_MAX_POLLS, sleep: opts.sleep });
      signature = r.signature;
      explorer = r.explorer_url;
      if (!r.confirmed) memoError = MEMO_PENDING;
    } catch (e) {
      memoError = e instanceof Error ? e.message : String(e);
    }
  } else memoError = "VETTER_SOLANA_SECRET_KEY is not set";

  await env.DB.prepare(
    `INSERT INTO verdicts (id, mint, symbol, decision, confidence, price_usd, created_at, record_json, hash, memo, signature, explorer_url, memo_error, steps_json, source, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, record.mint, record.symbol, record.decision, record.confidence, record.price_usd, record.created_at, canonicalJson(record), hash, memo, signature, explorer, memoError, JSON.stringify(steps), record.source, record.channel)
    .run();
  const registration = registrationOf({ signature, memo_error: memoError });
  const out: VetResponse = { id, mint: record.mint, symbol: record.symbol, verdict: record, hash, memo, signature, explorer_url: explorer, memo_error: memoError, registration, pre_registered: registration === "confirmed" };
  // Only now, after the memo attempt, do the model's notes and the verdict leave the Worker (notes first, in order).
  for (const e of held) await emit(e);
  await emit({ type: "registered", ...out });
  return out;
}

/**
 * Everything that must hold before a user's vet may spend anything: dedupe, the per-IP limit
 * (atomic), the token exists on CoinGecko, and the daily cap on user vets (atomic). Returns the
 * stored verdict when the mint was vetted minutes ago, null when a new vet may start.
 */
export async function admitVet(env: Env, req: VetRequest, request: Request): Promise<VetResponse | null> {
  const prior = await recentVerdict(env, req.mint);
  if (prior) return prior;
  const skip = trusted(env, request);
  if (!skip && (await ipLimited(env, request))) throw new HttpError(429, "rate limit: too many vets from this address this hour");
  await knownToken(coingecko(env, { edge: false }), req.mint);
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(502, "ANTHROPIC_API_KEY is not set");
  if (!skip && (await dailyCapReached(env))) throw new HttpError(429, "daily limit: the vets open to visitors are used up for today (UTC). The vetter's own picks continue on the scorecard.");
  return null;
}

/** Admission + vet, for the JSON API and MCP. */
export async function vetWithLimits(env: Env, req: VetRequest, request: Request): Promise<VetResponse> {
  return (await admitVet(env, req, request)) ?? vet(env, req, () => {});
}

const errorBody = (e: unknown) => ({ error: e instanceof Error ? e.message : String(e), ...(e instanceof HttpError && e.status === 404 ? { unknown_token: true } : {}) });

async function handleVet(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const cors = corsFor(request, env);
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body must be JSON" }, 400, cors);
  }
  const req = validateVetRequest(body);
  if (typeof req === "string") return json({ error: req }, 400, cors);
  const url = new URL(request.url);
  const stream = url.searchParams.get("stream") === "1" || (request.headers.get("accept") || "").includes("application/x-ndjson");

  let prior: VetResponse | null;
  try {
    prior = await admitVet(env, req, request);
    if (!stream) return json(prior ?? (await vet(env, req, () => {})), 200, cors);
  } catch (e) {
    return json(errorBody(e), e instanceof HttpError ? e.status : 502, cors);
  }
  if (prior) return new Response(JSON.stringify({ type: "registered", ...prior }) + "\n", { headers: { "content-type": "application/x-ndjson", ...cors } });

  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const send = async (e: unknown) => {
    try {
      await w.write(enc.encode(JSON.stringify(e) + "\n"));
    } catch {
      /* client went away; keep working so the verdict is still registered */
    }
  };
  ctx.waitUntil(
    vet(env, req, send)
      .catch((e) => send({ type: "error", error: e instanceof Error ? e.message : String(e) }))
      .finally(() => w.close().catch(() => {})),
  );
  return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", ...cors } });
}

// ---------- verdict history + scorecard ----------

/** The two views of the record. The vetter's own picks are the default and the headline; users' calls are separate. */
export type SourceFilter = "auto" | "user";

export function parseSourceFilter(x: unknown): SourceFilter {
  return x === "user" ? "user" : "auto";
}

const SNAP_COLS =
  "snap_1h_status, snap_1h_at, snap_1h_price, snap_1h_liquidity, snap_24h_status, snap_24h_at, snap_24h_price, snap_24h_liquidity";

function atVerdict(r: any, repeat: boolean): AtVerdict {
  return { price: r.price_usd ?? null, liquidity: r.liquidity_at ?? null, listed: r.token_found === 0 ? false : null, repeat };
}

function horizons(r: any, repeat: boolean) {
  const at = atVerdict(r, repeat);
  const s1 = rowSnapshot(r, "1h");
  const s24 = rowSnapshot(r, "24h");
  return {
    h1: { ...s1, ...horizonScore(r.decision, at, s1) },
    h24: { ...s24, ...horizonScore(r.decision, at, s24) },
  };
}

/**
 * The public track record of one source. Only verdicts whose memo is confirmed on Solana are
 * listed, summarised and scored. Per mint, the earliest listed verdict is the scored one.
 */
export async function listVerdicts(env: Env, limit = 50, source: SourceFilter = "auto") {
  // Scored from stored snapshots: no CoinGecko call needed for the summary.
  const all = await env.DB.prepare(
    `SELECT id, mint, symbol, decision, confidence, price_usd, created_at, hash, signature, explorer_url, source, channel,
            json_extract(record_json, '$.liquidity_usd') AS liquidity_at, json_extract(record_json, '$.token_found') AS token_found, ${SNAP_COLS}
     FROM verdicts WHERE source = ? AND ${REGISTERED_SQL} ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
  )
    .bind(source)
    .all<any>();
  const seen = new Set<string>();
  const scoredRows = (all.results || []).map((r) => {
    const repeat = seen.has(r.mint);
    seen.add(r.mint);
    return { r, hz: horizons(r, repeat) };
  });
  const summaryRows: SummaryRow[] = scoredRows.map(({ r, hz }) => ({ decision: r.decision, confidence: r.confidence, source: r.source, ...hz }));
  const unlisted = await env.DB.prepare(`SELECT COUNT(*) AS n FROM verdicts WHERE source = ? AND NOT (${REGISTERED_SQL})`).bind(source).first<{ n: number }>();

  const rows = scoredRows.reverse().slice(0, Math.min(200, Math.max(1, limit || 50)));
  // "Now" column: re-priced on load, shown for context, never scored.
  const cg = coingecko(env);
  const mints = [...new Set(rows.map(({ r }) => r.mint as string))];
  const prices: Record<string, { price_usd: number | null; liquidity_usd: number | null }> = {};
  let repriceError: string | null = null;
  for (let i = 0; i < mints.length; i += 30) {
    try {
      Object.assign(prices, multiPrices(await cg.tokensMulti(mints.slice(i, i + 30))));
    } catch (e) {
      repriceError = e instanceof Error ? e.message : String(e);
    }
  }
  const now = Date.now();
  const verdicts = rows.map(({ r, hz }) => {
    const p = prices[r.mint];
    return {
      id: r.id,
      mint: r.mint,
      symbol: r.symbol,
      decision: r.decision,
      confidence: r.confidence,
      price_usd: r.price_usd,
      liquidity_usd: r.liquidity_at ?? null,
      created_at: r.created_at,
      hash: r.hash,
      signature: r.signature,
      explorer_url: r.explorer_url,
      source: r.source,
      /** The list an auto pick came from. Never a caller's text. */
      channel: r.source === "auto" ? r.channel : null,
      pre_registered: true,
      h1: hz.h1,
      h24: hz.h24,
      /** The scored outcome is the 24h one. */
      score: hz.h24,
      price_now: p?.price_usd ?? null,
      liquidity_now: p?.liquidity_usd ?? null,
      now: repriceError && !p ? { return_pct: null, liquidity_gone: false } : nowChange(r.price_usd, p?.price_usd ?? null, p?.liquidity_usd ?? null, !!p),
    };
  });
  return {
    filter: source,
    verdicts,
    summary: summarize(summaryRows),
    /** Verdicts of this source that are stored but have no confirmed memo: reachable by id, not listed, not scored. */
    not_listed: Number(unlisted?.n ?? 0),
    repriced_at: new Date(now).toISOString(),
    reprice_error: repriceError,
    data_source: cg.source,
    attribution: "Data provided by CoinGecko (https://www.coingecko.com)",
  };
}

export async function getVerdict(env: Env, id: string) {
  const row = await env.DB.prepare("SELECT * FROM verdicts WHERE id = ?").bind(id).first<any>();
  if (!row) return null;
  return { ...rowToResponse(row), record_json: row.record_json, steps: JSON.parse(row.steps_json) };
}

/** The newest Solana pool's token, as a realistic "fresh call" for demos. */
async function freshCall(env: Env) {
  const j = await coingecko(env).newPools();
  const p = (j?.data || [])[0];
  const id: string | undefined = p?.relationships?.base_token?.data?.id;
  return { mint: id ? id.replace(/^solana_/, "") : null, pool: p?.attributes?.address ?? null, name: p?.attributes?.name ?? null, pool_created_at: p?.attributes?.pool_created_at ?? null };
}

async function health(env: Env) {
  let signer: string | null = null;
  let signerError: string | null = null;
  if (env.VETTER_SOLANA_SECRET_KEY) {
    try {
      signer = (await signerFromSecret(env.VETTER_SOLANA_SECRET_KEY)).address;
    } catch (e) {
      signerError = e instanceof Error ? e.message : String(e);
    }
  }
  const cfg = cgConfigFromEnv(env);
  return {
    ok: true,
    model: model(env),
    anthropic_key_set: !!env.ANTHROPIC_API_KEY,
    data_source: cfg.source,
    memo_signer: signer,
    memo_signer_error: signerError,
    cluster: clusterOf(env.SOLANA_RPC_URL || DEFAULT_RPC),
    limits: {
      vets_per_ip_per_hour: Number(env.VET_RATE_LIMIT_PER_HOUR || 10),
      user_vets_per_utc_day: Number(env.USER_VETS_PER_DAY || 60),
      auto_vets_per_utc_day: Number(env.AUTO_VETS_PER_DAY || 12),
      auto_vet_every_hours: Number(env.AUTO_VET_EVERY_HOURS || DEFAULT_VET_EVERY_HOURS),
    },
  };
}

// ---------- cron: snapshots + the vetter's own calls ----------

/**
 * Re-check memos that were sent but not seen confirmed when the verdict was stored: one RPC call
 * for all of them. Confirmed ones become pre-registered (and so listed); failed or expired ones
 * are marked as such and stay off the record.
 */
export async function recheckMemos(env: Env, now = Date.now(), fetchFn: FetchLike = (u, i) => fetch(u, i)) {
  const { results } = await env.DB.prepare(`SELECT id, signature, created_at FROM verdicts WHERE signature IS NOT NULL AND memo_error LIKE '${MEMO_PENDING}%' ORDER BY created_at ASC LIMIT 100`).all<{ id: string; signature: string; created_at: string }>();
  const rows = results || [];
  const res = { pending: rows.length, confirmed: 0, failed: 0, expired: 0 };
  if (!rows.length) return res;
  const states = await signatureStates(env.SOLANA_RPC_URL || DEFAULT_RPC, rows.map((r) => r.signature), fetchFn);
  const set = (id: string, memoError: string | null) =>
    env.DB.prepare(`UPDATE verdicts SET memo_error = ? WHERE id = ? AND memo_error LIKE '${MEMO_PENDING}%'`).bind(memoError, id).run();
  for (const r of rows) {
    const st = states[r.signature];
    if (st === "confirmed") {
      await set(r.id, null);
      res.confirmed++;
    } else if (st === "failed") {
      await set(r.id, "the memo transaction failed on Solana");
      res.failed++;
    } else if (now - Date.parse(r.created_at) > MEMO_EXPIRED_AFTER_MS) {
      await set(r.id, "the memo was sent but never confirmed (the transaction expired)");
      res.expired++;
    }
  }
  return res;
}

/**
 * One cron run (every 15 minutes). In a vet slot the vet goes first: ONE token, and its memo is
 * sent before anything else may use the run's subrequests. Then, in every run, the housekeeping:
 * due +1h/+24h snapshots and a re-check of unconfirmed memos, with whatever budget is left (what
 * does not fit is picked up 15 minutes later).
 */
export async function runScheduled(env: Env, scheduledTime: number, createOverride?: CreateMessage) {
  const out: Record<string, unknown> = { at: new Date(scheduledTime).toISOString() };
  const every = Number(env.AUTO_VET_EVERY_HOURS || DEFAULT_VET_EVERY_HOURS);
  const budget = new SubrequestBudget();
  if (isVetSlot(scheduledTime, every)) {
    if (!env.ANTHROPIC_API_KEY && !createOverride) out.auto = "skipped: ANTHROPIC_API_KEY is not set";
    else
      try {
        out.auto = await runAutoVets({
          db: env.DB,
          cg: coingecko(env, { edge: false, fetchFn: budget.fetch }),
          now: Date.now(),
          perRun: Number(env.AUTO_VETS_PER_RUN || 1),
          perDay: Number(env.AUTO_VETS_PER_DAY || 12),
          first: slotFirstList(scheduledTime, every),
          vet: (c) => vet(env, { mint: c.mint, channel: c.channel, source: "auto" }, () => {}, { create: createOverride, budget }),
        });
      } catch (e) {
        out.auto_error = e instanceof Error ? e.message : String(e);
      }
  }
  // After the vet and its memo, never before.
  try {
    out.snapshots = await fillSnapshots(env.DB, coingecko(env, { edge: false, fetchFn: budget.restFetch }), Date.now());
  } catch (e) {
    out.snapshots_error = e instanceof Error ? e.message : String(e);
  }
  try {
    out.memos = await recheckMemos(env, Date.now(), budget.restFetch);
  } catch (e) {
    out.memos_error = e instanceof Error ? e.message : String(e);
  }
  out.subrequests = budget.used;
  console.log(JSON.stringify({ cron: out }));
  return out;
}

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    const allowHeaders = { "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization, accept, mcp-session-id, mcp-protocol-version" };
    if (p === "/api/vet") {
      // Starts a vet: no cross-origin browser use (see originAllowed). On /mcp the same rule is applied to vet_call only.
      if (!originAllowed(request, env)) return json({ error: CROSS_ORIGIN_REFUSED() }, 403, {});
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...corsFor(request, env), ...allowHeaders } });
    } else if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...PUBLIC_CORS, ...allowHeaders } });
    try {
      if (p === "/api/vet" && request.method === "POST") return await handleVet(request, env, ctx);
      if (p === "/api/verdicts" && request.method === "GET")
        return json(await listVerdicts(env, Number(url.searchParams.get("limit") || 50), parseSourceFilter(url.searchParams.get("source"))));
      const m = /^\/api\/verdicts\/([0-9a-f-]{36})$/.exec(p);
      if (m && request.method === "GET") {
        const v = await getVerdict(env, m[1]);
        return v ? json(v) : json({ error: "not found" }, 404);
      }
      if (p === "/api/fresh" && request.method === "GET") return json(await freshCall(env));
      if (p === "/api/health") return json(await health(env));
      if (p === "/mcp") return await handleMcp(request, env, ctx);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
    if (p.startsWith("/api/")) return json({ error: "not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};

// Cloudflare Worker: JSON API + MCP endpoint + static front end (public/).

import Anthropic from "@anthropic-ai/sdk";
import { runAgent, type AgentEvent, type CreateMessage } from "./agent.js";
import { CoinGecko, cgConfigFromEnv, memoryCache, multiPrices, type JsonCache } from "./coingecko.js";
import { memoText, recordHash, canonicalJson, type VerdictRecord } from "./memo.js";
import { scoreVerdict, summarize } from "./scorecard.js";
import { sendMemo, signerFromSecret, clusterOf, DEFAULT_RPC } from "./solana.js";
import { isSolanaAddress } from "./tools.js";
import { handleMcp } from "./mcp.js";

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
  VET_DEDUPE_MINUTES?: string;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" };
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: JSON_HEADERS });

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

export function coingecko(env: Env) {
  return new CoinGecko(cgConfigFromEnv(env), (u, i) => fetch(u, i), workersCache());
}

function model(env: Env) {
  return env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
}

// ---------- vet ----------

export interface VetRequest {
  mint: string;
  channel?: string;
  called_at?: string;
}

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
  reused?: boolean;
}

export function validateVetRequest(body: any): VetRequest | string {
  if (!body || typeof body !== "object") return "body must be JSON";
  const mint = typeof body.mint === "string" ? body.mint.trim() : "";
  if (!isSolanaAddress(mint)) return "mint must be a Solana token address (base58)";
  const out: VetRequest = { mint };
  if (typeof body.channel === "string" && body.channel.trim()) out.channel = body.channel.trim().slice(0, 80);
  if (typeof body.called_at === "string" && Number.isFinite(Date.parse(body.called_at))) out.called_at = new Date(body.called_at).toISOString();
  return out;
}

async function rateLimited(env: Env, req: Request): Promise<boolean> {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (env.VET_API_TOKEN && token === env.VET_API_TOKEN) return false;
  const limit = Number(env.VET_RATE_LIMIT_PER_HOUR || 10);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const now = Math.floor(Date.now() / 1000);
  const win = now - (now % 3600);
  const row = await env.DB.prepare("SELECT count, window_start FROM rate WHERE key = ?").bind(ip).first<{ count: number; window_start: number }>();
  if (row && row.window_start === win && row.count >= limit) return true;
  if (row && row.window_start === win) await env.DB.prepare("UPDATE rate SET count = count + 1 WHERE key = ?").bind(ip).run();
  else await env.DB.prepare("INSERT OR REPLACE INTO rate (key, count, window_start) VALUES (?, 1, ?)").bind(ip, win).run();
  return false;
}

async function recentVerdict(env: Env, mint: string): Promise<VetResponse | null> {
  const minutes = Number(env.VET_DEDUPE_MINUTES || 10);
  if (!minutes) return null;
  const since = new Date(Date.now() - minutes * 60000).toISOString();
  const row = await env.DB.prepare("SELECT * FROM verdicts WHERE mint = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1").bind(mint, since).first<any>();
  return row ? { ...rowToResponse(row), reused: true } : null;
}

function rowToResponse(row: any): VetResponse {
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
  };
}

/** Run the agent, pre-register on Solana, store. Events stream to `emit`. */
export async function vet(env: Env, req: VetRequest, emit: (e: AgentEvent | Record<string, unknown>) => Promise<void> | void, createOverride?: CreateMessage): Promise<VetResponse> {
  if (!env.ANTHROPIC_API_KEY && !createOverride) throw new Error("ANTHROPIC_API_KEY is not set");
  const create: CreateMessage =
    createOverride ||
    ((p) => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }).beta.messages.create(p as any) as any);
  const cg = coingecko(env);
  const result = await runAgent(
    create,
    cg,
    { mint: req.mint, channel: req.channel, calledAt: req.called_at },
    { model: model(env), effort: env.ANTHROPIC_EFFORT || "medium", useFallbacks: env.ANTHROPIC_FALLBACKS !== "off" },
    emit,
  );
  const v = result.verdict;
  const id = crypto.randomUUID();
  const record: VerdictRecord = {
    v: 1,
    id,
    mint: req.mint,
    symbol: result.symbol,
    decision: v.decision,
    confidence: v.confidence,
    price_usd: result.priceAtVerdict,
    created_at: new Date().toISOString(),
    model: model(env),
    data_source: cg.source,
    rationale: v.rationale,
    key_risks: v.key_risks,
    key_positives: v.key_positives,
    numbers_used: v.numbers_used,
    adjustments: v.adjustments,
    unverified_numbers: v.unverified_numbers,
    model_decision: v.model_decision,
    model_confidence: v.model_confidence,
    channel: req.channel ?? null,
  };
  const hash = await recordHash(record);
  const memo = memoText(record, hash);
  let signature: string | null = null;
  let explorer: string | null = null;
  let memoError: string | null = null;
  await emit({ type: "registering", memo });
  if (env.VETTER_SOLANA_SECRET_KEY) {
    try {
      const r = await sendMemo({ secretKey: env.VETTER_SOLANA_SECRET_KEY, memo, rpcUrl: env.SOLANA_RPC_URL || DEFAULT_RPC });
      signature = r.signature;
      explorer = r.explorer_url;
      if (!r.confirmed) memoError = "sent, not yet confirmed when the verdict was stored";
    } catch (e) {
      memoError = e instanceof Error ? e.message : String(e);
    }
  } else memoError = "VETTER_SOLANA_SECRET_KEY is not set";

  const steps = result.runs.map((r) => ({ tool: r.tool, input: r.input, endpoint: r.endpoint, ok: r.ok, headline: r.headline, ms: r.ms }));
  await env.DB.prepare(
    `INSERT INTO verdicts (id, mint, symbol, decision, confidence, price_usd, created_at, record_json, hash, memo, signature, explorer_url, memo_error, steps_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, record.mint, record.symbol, record.decision, record.confidence, record.price_usd, record.created_at, canonicalJson(record), hash, memo, signature, explorer, memoError, JSON.stringify(steps))
    .run();
  const out: VetResponse = { id, mint: record.mint, symbol: record.symbol, verdict: record, hash, memo, signature, explorer_url: explorer, memo_error: memoError };
  await emit({ type: "registered", ...out });
  return out;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Dedupe + rate limit + vet, for the JSON API and MCP. */
export async function vetWithLimits(env: Env, req: VetRequest, request: Request): Promise<VetResponse> {
  const prior = await recentVerdict(env, req.mint);
  if (prior) return prior;
  if (await rateLimited(env, request)) throw new HttpError(429, "rate limit: too many vets from this address this hour");
  return vet(env, req, () => {});
}

async function handleVet(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  const req = validateVetRequest(body);
  if (typeof req === "string") return json({ error: req }, 400);
  const url = new URL(request.url);
  const stream = url.searchParams.get("stream") === "1" || (request.headers.get("accept") || "").includes("application/x-ndjson");

  if (!stream) {
    try {
      return json(await vetWithLimits(env, req, request));
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof HttpError ? e.status : 502);
    }
  }
  const prior = await recentVerdict(env, req.mint);
  if (prior) {
    return new Response(JSON.stringify({ type: "registered", ...prior }) + "\n", { headers: { "content-type": "application/x-ndjson", "access-control-allow-origin": "*" } });
  }
  if (await rateLimited(env, request)) return json({ error: "rate limit: too many vets from this address this hour" }, 429);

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
  return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "access-control-allow-origin": "*" } });
}

// ---------- verdict history + scorecard ----------

export async function listVerdicts(env: Env, limit = 50) {
  const { results } = await env.DB.prepare(
    "SELECT id, mint, symbol, decision, confidence, price_usd, created_at, hash, signature, explorer_url, memo_error FROM verdicts ORDER BY created_at DESC LIMIT ?",
  )
    .bind(Math.min(200, Math.max(1, limit)))
    .all<any>();
  const rows = results || [];
  const cg = coingecko(env);
  const mints = [...new Set(rows.map((r) => r.mint as string))];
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
  const scored = rows.map((r) => {
    const p = prices[r.mint];
    const score = repriceError && !p
      ? { outcome: "no_price" as const, return_pct: null, liquidity_gone: false }
      : scoreVerdict({
          decision: r.decision,
          price_at: r.price_usd,
          price_now: p?.price_usd ?? null,
          liquidity_now: p?.liquidity_usd ?? null,
          found_now: !!p,
          age_hours: (now - Date.parse(r.created_at)) / 3_600_000,
        });
    return { ...r, price_now: p?.price_usd ?? null, liquidity_now: p?.liquidity_usd ?? null, score };
  });
  return {
    verdicts: scored,
    summary: summarize(scored.filter((r) => !r.memo_error || r.signature)),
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
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    if (request.method === "OPTIONS")
      return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization, accept, mcp-session-id, mcp-protocol-version" } });
    try {
      if (p === "/api/vet" && request.method === "POST") return await handleVet(request, env, ctx);
      if (p === "/api/verdicts" && request.method === "GET") return json(await listVerdicts(env, Number(url.searchParams.get("limit") || 50)));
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

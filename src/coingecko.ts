// CoinGecko onchain (GeckoTerminal) API client and the pure functions that turn
// its JSON:API responses into the compact "facts" the agent reasons over.
//
// The same JSON comes from three bases:
//   CoinGecko Pro   https://pro-api.coingecko.com/api/v3/onchain/...  (x-cg-pro-api-key)
//   CoinGecko Demo  https://api.coingecko.com/api/v3/onchain/...      (x-cg-demo-api-key)
//   GeckoTerminal   https://api.geckoterminal.com/api/v2/...          (no key, dev only)

export interface CgConfig {
  base: string; // ends without a slash; onchain paths are appended (e.g. /networks/solana/...)
  headers: Record<string, string>;
  source: "coingecko-pro" | "coingecko-demo" | "geckoterminal";
}

export interface CgEnvLike {
  COINGECKO_API_KEY?: string;
  COINGECKO_PRO_API_KEY?: string;
  COINGECKO_BASE_URL?: string;
}

export function cgConfigFromEnv(env: CgEnvLike): CgConfig {
  const headers: Record<string, string> = { accept: "application/json" };
  if (env.COINGECKO_PRO_API_KEY) {
    headers["x-cg-pro-api-key"] = env.COINGECKO_PRO_API_KEY;
    return { base: trim(env.COINGECKO_BASE_URL) || "https://pro-api.coingecko.com/api/v3/onchain", headers, source: "coingecko-pro" };
  }
  if (env.COINGECKO_API_KEY) {
    headers["x-cg-demo-api-key"] = env.COINGECKO_API_KEY;
    return { base: trim(env.COINGECKO_BASE_URL) || "https://api.coingecko.com/api/v3/onchain", headers, source: "coingecko-demo" };
  }
  return { base: trim(env.COINGECKO_BASE_URL) || "https://api.geckoterminal.com/api/v2", headers, source: "geckoterminal" };
}

function trim(s?: string): string {
  return (s || "").trim().replace(/\/+$/, "");
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** A small TTL cache; the Worker passes one backed by the Cache API, tests a Map. */
export interface JsonCache {
  get(key: string): Promise<unknown | undefined>;
  put(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export function memoryCache(): JsonCache {
  const m = new Map<string, { v: unknown; exp: number }>();
  return {
    async get(k) {
      const e = m.get(k);
      if (!e || e.exp < Date.now()) return undefined;
      return e.v;
    },
    async put(k, v, ttl) {
      if (m.size > 500) m.clear(); // keep an isolate's memory bounded
      m.set(k, { v, exp: Date.now() + ttl * 1000 });
    },
  };
}

export class CgError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export class CoinGecko {
  constructor(
    private cfg: CgConfig,
    private fetchFn: FetchLike = fetch,
    private cache: JsonCache = memoryCache(),
  ) {}

  get source() {
    return this.cfg.source;
  }

  /** GET an onchain path such as `/networks/solana/tokens/<mint>`. 404 resolves to null. ttl 0 = no cache. */
  async get(path: string, ttlSeconds = 60): Promise<any | null> {
    const url = this.cfg.base + path;
    const cached = ttlSeconds > 0 ? await this.cache.get(url) : undefined;
    if (cached !== undefined) return cached;
    let res: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await this.fetchFn(url, { headers: this.cfg.headers });
      if (res.status !== 429) break;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
    if (!res) throw new CgError(0, "no response");
    if (res.status === 404) {
      if (ttlSeconds > 0) await this.cache.put(url, null, ttlSeconds);
      return null;
    }
    if (!res.ok) throw new CgError(res.status, `CoinGecko ${res.status} for ${path}`);
    const json = await res.json();
    if (ttlSeconds > 0) await this.cache.put(url, json, ttlSeconds);
    return json;
  }

  token(mint: string) {
    return this.get(`/networks/solana/tokens/${mint}`, 60);
  }
  tokenInfo(mint: string) {
    return this.get(`/networks/solana/tokens/${mint}/info`, 600);
  }
  tokenPools(mint: string) {
    return this.get(`/networks/solana/tokens/${mint}/pools?page=1`, 60);
  }
  poolTrades(pool: string) {
    return this.get(`/networks/solana/pools/${pool}/trades`, 30);
  }
  poolOhlcv(pool: string, timeframe: "minute" | "hour" | "day", aggregate: number, limit: number) {
    return this.get(`/networks/solana/pools/${pool}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd`, 60);
  }
  trendingPools() {
    return this.get(`/networks/solana/trending_pools?page=1`, 300);
  }
  /** Trending over a short window (5m): where pools 10-120 minutes old with real activity show up. */
  trendingPoolsShort() {
    return this.get(`/networks/solana/trending_pools?page=1&duration=5m`, 120);
  }
  /** page 1 is the newest (seconds old on Solana); page 10, the last, is a few minutes old. */
  newPools(page = 1) {
    return this.get(`/networks/solana/new_pools?page=${page}`, 120);
  }
  /** Up to 30 mints in one call: re-prices verdicts for the scorecard and the +1h/+24h snapshots. */
  tokensMulti(mints: string[], ttlSeconds = 120) {
    return this.get(`/networks/solana/tokens/multi/${mints.join(",")}`, ttlSeconds);
  }
}

// ---------- helpers ----------

export function num(x: unknown): number | null {
  if (x === null || x === undefined || x === "") return null;
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? n : null;
}

/** Round to a few significant digits so the model sees readable numbers. */
export function sig(x: number | null, digits = 4): number | null {
  if (x === null) return null;
  if (x === 0) return 0;
  return Number(x.toPrecision(digits));
}

function idAddr(id: string | undefined): string | null {
  if (!id) return null;
  const i = id.indexOf("_");
  return i >= 0 ? id.slice(i + 1) : id;
}

function hoursSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return sig((now - t) / 3_600_000, 3);
}

// ---------- compaction: response -> facts ----------

export interface TokenFacts {
  found: boolean;
  mint: string;
  name?: string;
  symbol?: string;
  price_usd?: number | null;
  fdv_usd?: number | null;
  market_cap_usd?: number | null;
  total_reserve_usd?: number | null;
  volume_24h_usd?: number | null;
  coingecko_coin_id?: string | null;
  top_pool_addresses?: string[];
}

export function tokenFacts(mint: string, json: any): TokenFacts {
  const a = json?.data?.attributes;
  if (!a) return { found: false, mint };
  return {
    found: true,
    mint,
    name: a.name,
    symbol: a.symbol,
    price_usd: sig(num(a.price_usd), 6),
    fdv_usd: sig(num(a.fdv_usd)),
    market_cap_usd: sig(num(a.market_cap_usd)),
    total_reserve_usd: sig(num(a.total_reserve_in_usd)),
    volume_24h_usd: sig(num(a.volume_usd?.h24)),
    coingecko_coin_id: a.coingecko_coin_id ?? null,
    top_pool_addresses: (json.data.relationships?.top_pools?.data || []).map((p: any) => idAddr(p.id)).filter(Boolean),
  };
}

export interface InfoFacts {
  found: boolean;
  mint_authority_revoked?: boolean | null;
  freeze_authority_revoked?: boolean | null;
  is_honeypot?: string | null;
  holders_count?: number | null;
  top10_holders_pct?: number | null;
  holders_11_20_pct?: number | null;
  holders_21_40_pct?: number | null;
  holders_rest_pct?: number | null;
  developer_holding_pct?: number | null;
  gt_score?: number | null;
  gt_verified?: boolean | null;
  has_website?: boolean;
  has_twitter?: boolean;
  has_telegram?: boolean;
  categories?: string[];
  /** pump.fun-style launchpad: has the token graduated to a real AMM pool? null when not a launchpad token. */
  launchpad_graduated?: boolean | null;
}

function yesNo(x: unknown): boolean | null {
  // GeckoTerminal reports "no" when the authority is absent (= revoked), "yes" when it exists.
  if (x === "no") return true;
  if (x === "yes") return false;
  return null;
}

export function infoFacts(json: any): InfoFacts {
  const a = json?.data?.attributes;
  if (!a) return { found: false };
  const d = a.holders?.distribution_percentage || {};
  return {
    found: true,
    mint_authority_revoked: yesNo(a.mint_authority),
    freeze_authority_revoked: yesNo(a.freeze_authority),
    is_honeypot: a.is_honeypot ?? null,
    holders_count: num(a.holders?.count),
    top10_holders_pct: sig(num(d.top_10)),
    holders_11_20_pct: sig(num(d["11_20"] ?? d["11_30"])),
    holders_21_40_pct: sig(num(d["21_40"] ?? d["31_50"])),
    holders_rest_pct: sig(num(d.rest)),
    developer_holding_pct: sig(num(a.developer_holding_percentage)),
    gt_score: sig(num(a.gt_score), 3),
    gt_verified: typeof a.gt_verified === "boolean" ? a.gt_verified : null,
    has_website: Array.isArray(a.websites) && a.websites.length > 0,
    has_twitter: !!a.twitter_handle,
    has_telegram: !!a.telegram_handle,
    categories: Array.isArray(a.categories) ? a.categories.slice(0, 5) : [],
    launchpad_graduated: a.launchpad_details ? !!a.launchpad_details.completed : null,
  };
}

export interface PoolFacts {
  address: string;
  name: string;
  dex: string | null;
  token_side: "base" | "quote";
  age_hours: number | null;
  liquidity_usd: number | null;
  price_usd: number | null;
  fdv_usd: number | null;
  market_cap_usd: number | null;
  price_change_pct: Record<string, number | null>;
  volume_usd: Record<string, number | null>;
  /** Buys/sells of the vetted token (inverted when the token is the pool's quote side). */
  txns: Record<string, { buys: number | null; sells: number | null; buyers: number | null; sellers: number | null }>;
  locked_liquidity_pct: number | null;
}

const WINDOWS = ["m5", "h1", "h6", "h24"] as const;

export function poolFacts(mint: string, p: any, now: number): PoolFacts {
  const a = p.attributes || {};
  const base = idAddr(p.relationships?.base_token?.data?.id);
  const side: "base" | "quote" = base === mint ? "base" : "quote";
  const pc: Record<string, number | null> = {};
  const vol: Record<string, number | null> = {};
  const tx: PoolFacts["txns"] = {};
  for (const w of WINDOWS) {
    pc[w] = side === "base" ? sig(num(a.price_change_percentage?.[w]), 3) : null; // pool change is for the base token
    vol[w] = sig(num(a.volume_usd?.[w]));
    const t = a.transactions?.[w] || {};
    tx[w] =
      side === "base"
        ? { buys: num(t.buys), sells: num(t.sells), buyers: num(t.buyers), sellers: num(t.sellers) }
        : { buys: num(t.sells), sells: num(t.buys), buyers: num(t.sellers), sellers: num(t.buyers) };
  }
  return {
    address: a.address,
    name: a.name,
    dex: p.relationships?.dex?.data?.id ?? null,
    token_side: side,
    age_hours: hoursSince(a.pool_created_at, now),
    liquidity_usd: sig(num(a.reserve_in_usd)),
    price_usd: sig(num(side === "base" ? a.base_token_price_usd : a.quote_token_price_usd), 6),
    fdv_usd: side === "base" ? sig(num(a.fdv_usd)) : null,
    market_cap_usd: side === "base" ? sig(num(a.market_cap_usd)) : null,
    price_change_pct: pc,
    volume_usd: vol,
    txns: tx,
    locked_liquidity_pct: sig(num(a.locked_liquidity_percentage), 3),
  };
}

export interface PoolsFacts {
  pool_count: number;
  total_liquidity_usd: number | null;
  oldest_pool_age_hours: number | null;
  pools: PoolFacts[]; // top 5 by liquidity
}

export function poolsFacts(mint: string, json: any, now: number): PoolsFacts {
  const list = Array.isArray(json?.data) ? json.data : [];
  const pools = list.map((p: any) => poolFacts(mint, p, now));
  pools.sort((x: PoolFacts, y: PoolFacts) => (y.liquidity_usd ?? 0) - (x.liquidity_usd ?? 0));
  const liq = pools.reduce((s: number, p: PoolFacts) => s + (p.liquidity_usd ?? 0), 0);
  const ages = pools.map((p: PoolFacts) => p.age_hours).filter((x: number | null): x is number => x !== null);
  return {
    pool_count: pools.length,
    total_liquidity_usd: pools.length ? sig(liq) : null,
    oldest_pool_age_hours: ages.length ? Math.max(...ages) : null,
    pools: pools.slice(0, 5),
  };
}

export interface TradesFacts {
  trade_count: number;
  window_minutes: number | null;
  buys: number;
  sells: number;
  buy_volume_usd: number;
  sell_volume_usd: number;
  unique_wallets: number;
  largest_sell_usd: number | null;
  largest_buy_usd: number | null;
  /** Share of sell volume from the 3 biggest selling wallets. */
  top3_seller_share_of_sells: number | null;
  sells_over_1k_usd: number;
  newest_trade_minutes_ago: number | null;
}

export function tradesFacts(mint: string, json: any, now: number): TradesFacts {
  const list = Array.isArray(json?.data) ? json.data : [];
  let buys = 0,
    sells = 0,
    bv = 0,
    sv = 0,
    big = 0;
  let maxS: number | null = null,
    maxB: number | null = null;
  const wallets = new Set<string>();
  const sellers = new Map<string, number>();
  let tMin = Infinity,
    tMax = -Infinity;
  for (const t of list) {
    const a = t.attributes || {};
    // The API's `kind` is relative to the pool's base token; recompute it from the token flow.
    let kind: string = a.kind;
    if (a.to_token_address === mint) kind = "buy";
    else if (a.from_token_address === mint) kind = "sell";
    const v = num(a.volume_in_usd) ?? 0;
    if (a.tx_from_address) wallets.add(a.tx_from_address);
    const ts = Date.parse(a.block_timestamp);
    if (Number.isFinite(ts)) {
      tMin = Math.min(tMin, ts);
      tMax = Math.max(tMax, ts);
    }
    if (kind === "sell") {
      sells++;
      sv += v;
      if (v > 1000) big++;
      maxS = Math.max(maxS ?? 0, v);
      sellers.set(a.tx_from_address, (sellers.get(a.tx_from_address) || 0) + v);
    } else {
      buys++;
      bv += v;
      maxB = Math.max(maxB ?? 0, v);
    }
  }
  const top3 = [...sellers.values()].sort((a, b) => b - a).slice(0, 3).reduce((s, x) => s + x, 0);
  return {
    trade_count: list.length,
    window_minutes: list.length > 1 ? sig((tMax - tMin) / 60000, 3) : null,
    buys,
    sells,
    buy_volume_usd: sig(bv) ?? 0,
    sell_volume_usd: sig(sv) ?? 0,
    unique_wallets: wallets.size,
    largest_sell_usd: sig(maxS),
    largest_buy_usd: sig(maxB),
    top3_seller_share_of_sells: sv > 0 ? sig(top3 / sv, 3) : null,
    sells_over_1k_usd: big,
    newest_trade_minutes_ago: Number.isFinite(tMax) ? sig((now - tMax) / 60000, 3) : null,
  };
}

export interface OhlcvFacts {
  candles: number;
  timeframe: string;
  first_open: number | null;
  last_close: number | null;
  change_pct: number | null;
  high: number | null;
  low: number | null;
  drawdown_from_high_pct: number | null;
  total_volume_usd: number | null;
  last_quarter_volume_share: number | null;
  /** Last 12 closes, oldest first, for a sense of shape. */
  recent_closes: (number | null)[];
}

export function ohlcvFacts(json: any, timeframe: string): OhlcvFacts {
  const raw: any[] = json?.data?.attributes?.ohlcv_list || [];
  const rows = [...raw].sort((a, b) => a[0] - b[0]); // API returns newest first
  if (!rows.length)
    return { candles: 0, timeframe, first_open: null, last_close: null, change_pct: null, high: null, low: null, drawdown_from_high_pct: null, total_volume_usd: null, last_quarter_volume_share: null, recent_closes: [] };
  const open = num(rows[0][1]);
  const close = num(rows[rows.length - 1][4]);
  const high = Math.max(...rows.map((r) => num(r[2]) ?? -Infinity));
  const low = Math.min(...rows.map((r) => num(r[3]) ?? Infinity));
  const vols = rows.map((r) => num(r[5]) ?? 0);
  const tv = vols.reduce((s, x) => s + x, 0);
  const q = Math.max(1, Math.floor(rows.length / 4));
  const lastQ = vols.slice(-q).reduce((s, x) => s + x, 0);
  return {
    candles: rows.length,
    timeframe,
    first_open: sig(open, 6),
    last_close: sig(close, 6),
    change_pct: open && close !== null ? sig(((close - open) / open) * 100, 3) : null,
    high: sig(high, 6),
    low: sig(low, 6),
    drawdown_from_high_pct: close !== null && high > 0 ? sig(((close - high) / high) * 100, 3) : null,
    total_volume_usd: sig(tv),
    last_quarter_volume_share: tv > 0 ? sig(lastQ / tv, 3) : null,
    recent_closes: rows.slice(-12).map((r) => sig(num(r[4]), 5)),
  };
}

export interface MarketContextFacts {
  list: "trending" | "new";
  pools: { name: string; token: string | null; age_hours: number | null; liquidity_usd: number | null; h24_change_pct: number | null; h24_volume_usd: number | null }[];
  median_liquidity_usd: number | null;
  median_h24_change_pct: number | null;
  contains_mint: boolean;
}

export function marketContextFacts(list: "trending" | "new", json: any, mint: string, now: number): MarketContextFacts {
  const data = Array.isArray(json?.data) ? json.data : [];
  const pools = data.slice(0, 20).map((p: any) => ({
    name: p.attributes?.name,
    token: idAddr(p.relationships?.base_token?.data?.id),
    age_hours: hoursSince(p.attributes?.pool_created_at, now),
    liquidity_usd: sig(num(p.attributes?.reserve_in_usd)),
    h24_change_pct: sig(num(p.attributes?.price_change_percentage?.h24), 3),
    h24_volume_usd: sig(num(p.attributes?.volume_usd?.h24)),
  }));
  const med = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  };
  return {
    list,
    pools: pools.slice(0, 10),
    median_liquidity_usd: med(pools.map((p: any) => p.liquidity_usd)),
    median_h24_change_pct: med(pools.map((p: any) => p.h24_change_pct)),
    contains_mint: pools.some((p: any) => p.token === mint),
  };
}

/** Price per mint from /tokens/multi. */
export function multiPrices(json: any): Record<string, { price_usd: number | null; liquidity_usd: number | null }> {
  const out: Record<string, { price_usd: number | null; liquidity_usd: number | null }> = {};
  for (const t of Array.isArray(json?.data) ? json.data : []) {
    const a = t.attributes || {};
    if (a.address) out[a.address] = { price_usd: num(a.price_usd), liquidity_usd: num(a.total_reserve_in_usd) };
  }
  return out;
}

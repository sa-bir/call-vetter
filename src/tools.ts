// Tools the agent may call. Each one hits a CoinGecko onchain endpoint and returns
// compact facts (see coingecko.ts) plus a one-line headline for the live UI.

import type Anthropic from "@anthropic-ai/sdk";
import {
  CoinGecko,
  infoFacts,
  marketContextFacts,
  ohlcvFacts,
  poolsFacts,
  tokenFacts,
  tradesFacts,
  type InfoFacts,
  type OhlcvFacts,
  type PoolsFacts,
  type TokenFacts,
  type TradesFacts,
} from "./coingecko.js";
import { VERDICT_TOOL } from "./verdict.js";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function isSolanaAddress(s: unknown): s is string {
  return typeof s === "string" && BASE58.test(s);
}

const poolArg: Anthropic.Tool.InputSchema = {
  type: "object",
  properties: { pool: { type: "string", description: "Pool address returned by get_token_pools." } },
  required: ["pool"],
  additionalProperties: false,
};

export const DATA_TOOLS: Anthropic.Tool[] = [
  {
    name: "get_token",
    description:
      "CoinGecko onchain token snapshot for the called mint: price, FDV, market cap, total liquidity across pools, 24h volume, top pools. Call this first. found=false means CoinGecko has no record of the token.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_token_security",
    description:
      "CoinGecko token info: mint/freeze authority status, honeypot flag, holder count and concentration (top 10 share), developer holding, GeckoTerminal trust score, socials.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_token_pools",
    description:
      "All liquidity pools for the mint (top 5 by liquidity shown): DEX, age in hours, liquidity, price change and volume per window (m5/h1/h6/h24), buys/sells and unique buyers/sellers per window, locked liquidity share.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "get_pool_trades",
    description:
      "The latest ~300 trades in one pool: buy/sell count and USD volume, unique wallets, largest buy and sell, how concentrated the selling is (top-3 sellers' share), sells over $1k.",
    input_schema: poolArg,
    strict: true,
  },
  {
    name: "get_pool_ohlcv",
    description:
      "Price candles for one pool. timeframe 'minute' (last 60 one-minute candles: momentum right now) or 'hour' (last 48 hourly candles: trend and drawdown). Returns change, high/low, drawdown from high, volume concentration in the last quarter of the window.",
    input_schema: {
      type: "object",
      properties: {
        pool: { type: "string", description: "Pool address returned by get_token_pools." },
        timeframe: { type: "string", enum: ["minute", "hour"] },
      },
      required: ["pool", "timeframe"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_market_context",
    description:
      "Solana-wide context from CoinGecko: 'trending' or 'new' pools, with median liquidity and 24h change, and whether the called token is among them. Optional; use it to judge whether the token's numbers are unusual.",
    input_schema: {
      type: "object",
      properties: { list: { type: "string", enum: ["trending", "new"] } },
      required: ["list"],
      additionalProperties: false,
    },
    strict: true,
  },
];

export const ALL_TOOLS: Anthropic.Tool[] = [...DATA_TOOLS, VERDICT_TOOL];

export interface ToolRun {
  tool: string;
  input: Record<string, unknown>;
  endpoint: string;
  ok: boolean;
  facts: unknown;
  headline: string;
  ms: number;
}

const fmtUsd = (x: number | null | undefined) =>
  x === null || x === undefined ? "n/a" : x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}k` : `$${x.toPrecision(3)}`;
const fmtPct = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : `${x > 0 ? "+" : ""}${x}%`);
const fmtH = (h: number | null | undefined) => (h === null || h === undefined ? "n/a" : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`);

export function headlineFor(tool: string, facts: any): string {
  switch (tool) {
    case "get_token": {
      const f = facts as TokenFacts;
      if (!f.found) return "CoinGecko has no record of this token";
      return `${f.symbol} price $${f.price_usd} · FDV ${fmtUsd(f.fdv_usd)} · liquidity ${fmtUsd(f.total_reserve_usd)} · 24h vol ${fmtUsd(f.volume_24h_usd)}`;
    }
    case "get_token_security": {
      const f = facts as InfoFacts;
      if (!f.found) return "no token info";
      const auth = `mint ${f.mint_authority_revoked === true ? "revoked" : f.mint_authority_revoked === false ? "ACTIVE" : "?"}, freeze ${f.freeze_authority_revoked === true ? "revoked" : f.freeze_authority_revoked === false ? "ACTIVE" : "?"}`;
      return `${auth} · holders ${f.holders_count ?? "n/a"} · top10 ${f.top10_holders_pct ?? "n/a"}% · honeypot ${f.is_honeypot ?? "?"}`;
    }
    case "get_token_pools": {
      const f = facts as PoolsFacts;
      if (!f.pool_count) return "no pools";
      const p = f.pools[0];
      return `${f.pool_count} pools · top ${p.dex} age ${fmtH(p.age_hours)} · liq ${fmtUsd(p.liquidity_usd)} · h1 ${fmtPct(p.price_change_pct.h1)} · h1 buys/sells ${p.txns.h1.buys}/${p.txns.h1.sells}`;
    }
    case "get_pool_trades": {
      const f = facts as TradesFacts;
      if (!f.trade_count) return "no recent trades";
      return `${f.trade_count} trades in ${f.window_minutes ?? "?"} min · buys/sells ${f.buys}/${f.sells} · ${f.unique_wallets} wallets · largest sell ${fmtUsd(f.largest_sell_usd)}`;
    }
    case "get_pool_ohlcv": {
      const f = facts as OhlcvFacts;
      if (!f.candles) return "no candles";
      return `${f.candles} ${f.timeframe} candles · change ${fmtPct(f.change_pct)} · ${fmtPct(f.drawdown_from_high_pct)} from high`;
    }
    case "get_market_context": {
      const f = facts as any;
      return `${f.list}: median liq ${fmtUsd(f.median_liquidity_usd)} · median 24h ${fmtPct(f.median_h24_change_pct)} · token listed: ${f.contains_mint ? "yes" : "no"}`;
    }
  }
  return "";
}

/** Run one data tool. Errors are returned as facts so the agent can abstain honestly. */
export async function runTool(cg: CoinGecko, mint: string, name: string, input: Record<string, unknown>, now = Date.now()): Promise<ToolRun> {
  const t0 = Date.now();
  let endpoint = "";
  try {
    let facts: unknown;
    switch (name) {
      case "get_token":
        endpoint = `/networks/solana/tokens/${mint}`;
        facts = tokenFacts(mint, await cg.token(mint));
        break;
      case "get_token_security":
        endpoint = `/networks/solana/tokens/${mint}/info`;
        facts = infoFacts(await cg.tokenInfo(mint));
        break;
      case "get_token_pools":
        endpoint = `/networks/solana/tokens/${mint}/pools`;
        facts = poolsFacts(mint, await cg.tokenPools(mint), now);
        break;
      case "get_pool_trades": {
        const pool = input.pool;
        if (!isSolanaAddress(pool)) throw new Error("pool must be a Solana address");
        endpoint = `/networks/solana/pools/${pool}/trades`;
        facts = tradesFacts(mint, await cg.poolTrades(pool), now);
        break;
      }
      case "get_pool_ohlcv": {
        const pool = input.pool;
        if (!isSolanaAddress(pool)) throw new Error("pool must be a Solana address");
        const tf = input.timeframe === "minute" ? "minute" : "hour";
        endpoint = `/networks/solana/pools/${pool}/ohlcv/${tf}`;
        facts = ohlcvFacts(await cg.poolOhlcv(pool, tf, 1, tf === "minute" ? 60 : 48), tf);
        break;
      }
      case "get_market_context": {
        const list = input.list === "new" ? "new" : "trending";
        endpoint = `/networks/solana/${list === "new" ? "new_pools" : "trending_pools"}`;
        facts = marketContextFacts(list, list === "new" ? await cg.newPools() : await cg.trendingPools(), mint, now);
        break;
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
    return { tool: name, input, endpoint, ok: true, facts, headline: headlineFor(name, facts), ms: Date.now() - t0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { tool: name, input, endpoint, ok: false, facts: { error: msg }, headline: `error: ${msg}`, ms: Date.now() - t0 };
  }
}

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CoinGecko,
  cgConfigFromEnv,
  infoFacts,
  marketContextFacts,
  multiPrices,
  ohlcvFacts,
  poolsFacts,
  tokenFacts,
  tradesFacts,
} from "../src/coingecko.js";

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const NEW = readFileSync(new URL("./fixtures/new_ids.txt", import.meta.url), "utf8").trim().split(" ");
const NOW = Date.parse("2026-12-15T04:52:00Z");

describe("config", () => {
  it("defaults to keyless GeckoTerminal", () => {
    const c = cgConfigFromEnv({});
    expect(c.source).toBe("geckoterminal");
    expect(c.base).toBe("https://api.geckoterminal.com/api/v2");
  });
  it("uses the Demo key header and CoinGecko onchain base", () => {
    const c = cgConfigFromEnv({ COINGECKO_API_KEY: "k" });
    expect(c.base).toBe("https://api.coingecko.com/api/v3/onchain");
    expect(c.headers["x-cg-demo-api-key"]).toBe("k");
  });
  it("prefers the Pro key", () => {
    const c = cgConfigFromEnv({ COINGECKO_API_KEY: "d", COINGECKO_PRO_API_KEY: "p" });
    expect(c.base).toBe("https://pro-api.coingecko.com/api/v3/onchain");
    expect(c.headers["x-cg-pro-api-key"]).toBe("p");
    expect(c.headers["x-cg-demo-api-key"]).toBeUndefined();
  });
});

describe("client", () => {
  it("builds onchain URLs, caches, and maps 404 to null", async () => {
    const calls: string[] = [];
    const f = async (url: string) => {
      calls.push(url);
      if (url.includes("So111")) return new Response(JSON.stringify(fx("unknown_token.json")), { status: 404 });
      return new Response(JSON.stringify(fx("bonk_token.json")), { status: 200 });
    };
    const cg = new CoinGecko(cgConfigFromEnv({ COINGECKO_API_KEY: "k" }), f);
    expect((await cg.token(BONK)).data.attributes.symbol).toBe("Bonk");
    await cg.token(BONK);
    expect(calls).toEqual([`https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/${BONK}`]);
    expect(await cg.token("So11111111111111111111111111111111111111113")).toBeNull();
  });
  it("retries on 429", async () => {
    let n = 0;
    const f = async () => (++n < 2 ? new Response("{}", { status: 429 }) : new Response(JSON.stringify(fx("bonk_token.json"))));
    const cg = new CoinGecko(cgConfigFromEnv({}), f);
    expect(await cg.token(BONK)).not.toBeNull();
    expect(n).toBe(2);
  });
});

describe("facts", () => {
  it("token", () => {
    const t = tokenFacts(BONK, fx("bonk_token.json"));
    expect(t.found).toBe(true);
    expect(t.symbol).toBe("Bonk");
    expect(t.price_usd).toBeGreaterThan(0);
    expect(t.top_pool_addresses?.length).toBeGreaterThan(0);
    expect(tokenFacts(BONK, null).found).toBe(false);
  });
  it("info: authorities and holders", () => {
    const i = infoFacts(fx("bonk_info.json"));
    expect(i.mint_authority_revoked).toBe(true);
    expect(i.freeze_authority_revoked).toBe(true);
    expect(i.holders_count).toBeGreaterThan(1000);
    expect(i.top10_holders_pct).toBeGreaterThan(0);
    const n = infoFacts(fx("new_info.json"));
    expect(n.found).toBe(true);
    expect(n.launchpad_graduated).toBe(false);
  });
  it("pools: sorted by liquidity, side-aware", () => {
    const p = poolsFacts(BONK, fx("bonk_pools.json"), NOW);
    expect(p.pool_count).toBeGreaterThan(1);
    expect(p.pools.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < p.pools.length; i++) expect(p.pools[i - 1].liquidity_usd! >= p.pools[i].liquidity_usd!).toBe(true);
    expect(p.pools[0].age_hours).toBeGreaterThan(0);
    const np = poolsFacts(NEW[0], fx("new_token_pools.json"), NOW);
    expect(np.pool_count).toBeGreaterThan(0);
  });
  it("pools: quote-side token inverts buys and sells", () => {
    const pool = {
      attributes: { address: "x", name: "SOL / T", transactions: { h1: { buys: 10, sells: 2, buyers: 5, sellers: 1 } } },
      relationships: { base_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } } },
    };
    const p = poolsFacts("T", { data: [pool] }, NOW).pools[0];
    expect(p.token_side).toBe("quote");
    expect(p.txns.h1).toEqual({ buys: 2, sells: 10, buyers: 1, sellers: 5 });
  });
  it("trades: buy/sell split from token flow", () => {
    const t = tradesFacts(BONK, fx("bonk_trades.json"), NOW);
    expect(t.trade_count).toBe(300);
    expect(t.buys + t.sells).toBe(300);
    expect(t.unique_wallets).toBeGreaterThan(1);
    expect(t.top3_seller_share_of_sells === null || (t.top3_seller_share_of_sells >= 0 && t.top3_seller_share_of_sells <= 1)).toBe(true);
    const nt = tradesFacts(NEW[0], fx("new_trades.json"), NOW);
    expect(nt.trade_count).toBeGreaterThanOrEqual(0);
  });
  it("ohlcv: oldest-first change and drawdown", () => {
    const o = ohlcvFacts(fx("bonk_ohlcv_hour.json"), "hour");
    expect(o.candles).toBeGreaterThan(10);
    expect(o.drawdown_from_high_pct!).toBeLessThanOrEqual(0);
    expect(o.recent_closes.length).toBe(12);
    const synthetic = ohlcvFacts({ data: { attributes: { ohlcv_list: [[2, 2, 2, 1, 1, 10], [1, 1, 3, 1, 2, 30]] } } }, "minute");
    expect(synthetic.first_open).toBe(1);
    expect(synthetic.last_close).toBe(1);
    expect(synthetic.high).toBe(3);
    expect(ohlcvFacts(null, "hour").candles).toBe(0);
  });
  it("market context + multi prices", () => {
    const m = marketContextFacts("trending", fx("trending_pools.json"), BONK, NOW);
    expect(m.pools.length).toBeGreaterThan(0);
    expect(m.median_liquidity_usd).not.toBeNull();
    const mp = multiPrices({ data: [fx("bonk_token.json").data] });
    expect(mp[BONK].price_usd).toBeGreaterThan(0);
  });
});

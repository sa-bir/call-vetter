import { readFileSync } from "node:fs";

export const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
export const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const BONK_POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
export const [NEW_MINT, NEW_POOL] = readFileSync(new URL("./fixtures/new_ids.txt", import.meta.url), "utf8").trim().split(" ");

/** Serves recorded CoinGecko onchain responses (any base) and fake devnet RPC. */
export function fixtureFetch(log: string[] = []) {
  const routes: [RegExp, string][] = [
    [new RegExp(`/tokens/${BONK}/pools`), "bonk_pools.json"],
    [new RegExp(`/tokens/${BONK}/info`), "bonk_info.json"],
    [new RegExp(`/tokens/multi/`), "__multi"],
    [new RegExp(`/tokens/${BONK}$`), "bonk_token.json"],
    [new RegExp(`/pools/${BONK_POOL}/trades`), "bonk_trades.json"],
    [new RegExp(`/pools/${BONK_POOL}/ohlcv/hour`), "bonk_ohlcv_hour.json"],
    [new RegExp(`/tokens/${NEW_MINT}/pools`), "new_token_pools.json"],
    [new RegExp(`/tokens/${NEW_MINT}/info`), "new_info.json"],
    [new RegExp(`/tokens/${NEW_MINT}$`), "new_token.json"],
    [new RegExp(`/pools/${NEW_POOL}/trades`), "new_trades.json"],
    [new RegExp(`/pools/${NEW_POOL}/ohlcv/minute`), "new_ohlcv_minute.json"],
    [/trending_pools/, "trending_pools.json"],
    [/new_pools/, "new_pools.json"],
  ];
  return async (input: any, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.url;
    log.push(url);
    if (url.includes("solana.com")) {
      const body = JSON.parse(String(init!.body));
      const r =
        body.method === "getLatestBlockhash"
          ? { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 10 } }
          : body.method === "sendTransaction"
            ? "sig"
            : { value: [{ confirmationStatus: "confirmed", err: null }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }));
    }
    for (const [re, file] of routes) {
      if (!re.test(url.split("?")[0])) continue;
      if (file === "__multi") return new Response(JSON.stringify({ data: [fx("bonk_token.json").data] }));
      return new Response(JSON.stringify(fx(file)));
    }
    return new Response(JSON.stringify(fx("unknown_token.json")), { status: 404 });
  };
}

/** Scripted stand-in for client.beta.messages.create. */
export function scriptedModel(turns: any[][]) {
  const calls: any[] = [];
  let i = 0;
  const create = async (params: any) => {
    calls.push(JSON.parse(JSON.stringify(params)));
    const content = turns[Math.min(i++, turns.length - 1)];
    return { content, stop_reason: content.some((b: any) => b.type === "tool_use") ? "tool_use" : "end_turn" };
  };
  return { create, calls };
}

export const tu = (id: string, name: string, input: any = {}) => ({ type: "tool_use", id, name, input });

/** Tiny in-memory stand-in for the D1 queries the Worker runs. */
export function fakeD1() {
  const verdicts: any[] = [];
  const rate = new Map<string, { count: number; window_start: number }>();
  const COLS = ["id", "mint", "symbol", "decision", "confidence", "price_usd", "created_at", "record_json", "hash", "memo", "signature", "explorer_url", "memo_error", "steps_json"];
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    async first<T>(): Promise<T | null> {
      if (sql.startsWith("SELECT count")) return (rate.get(args[0]) as any) ?? null;
      if (sql.includes("WHERE mint = ?"))
        return (verdicts.filter((v) => v.mint === args[0] && v.created_at > args[1]).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] as any) ?? null;
      if (sql.includes("WHERE id = ?")) return (verdicts.find((v) => v.id === args[0]) as any) ?? null;
      throw new Error("unexpected first: " + sql);
    },
    async all<T>(): Promise<{ results: T[] }> {
      return { results: [...verdicts].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, args[0]) as T[] };
    },
    async run() {
      if (sql.startsWith("INSERT INTO verdicts")) verdicts.push(Object.fromEntries(COLS.map((c, i) => [c, args[i]])));
      else if (sql.startsWith("UPDATE rate")) rate.get(args[0])!.count++;
      else if (sql.startsWith("INSERT OR REPLACE INTO rate")) rate.set(args[0], { count: 1, window_start: args[1] });
      else throw new Error("unexpected run: " + sql);
      return {};
    },
  });
  return { db: { prepare: (sql: string) => stmt(sql.trim()) } as any, verdicts };
}

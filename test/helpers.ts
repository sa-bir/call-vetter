import { readFileSync } from "node:fs";
import { getBase58Decoder } from "@solana/kit";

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

/** A throwaway memo key generated for one test (never funded, never used on any cluster), base58. */
export async function testSecret(): Promise<string> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pk8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return getBase58Decoder().decode(new Uint8Array([...pk8.slice(-32), ...pub]));
}

/** A fake devnet RPC: `status(n)` gives the nth getSignatureStatuses answer; `send` false makes sendTransaction fail. */
export function fakeRpc(opts: { status?: (n: number) => unknown | Response; send?: boolean } = {}) {
  let polls = 0;
  const calls: string[] = [];
  const handle = (init?: RequestInit): Response => {
    const body = JSON.parse(String(init!.body));
    calls.push(body.method);
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    if (body.method === "getLatestBlockhash") return reply({ value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 10 } });
    if (body.method === "sendTransaction") return opts.send === false ? new Response("forbidden", { status: 403 }) : reply("sig");
    const st = opts.status ? opts.status(++polls) : { confirmationStatus: "confirmed", err: null };
    if (st instanceof Response) return st;
    return reply({ value: (body.params[0] as string[]).map(() => st) });
  };
  return { handle, calls };
}

let mintSeq = 0;
/** A fresh, valid-looking Solana address for tests that must not hit a cached CoinGecko answer. */
export function someMint(): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = ++mintSeq + Math.floor(Math.random() * 1e9) * 1000;
  let out = "";
  while (n > 0) {
    out = alphabet[n % 58] + out;
    n = Math.floor(n / 58);
  }
  return ("Test" + out).padEnd(44, "x");
}

/**
 * A fetch for the HTTP tests: CoinGecko knows every mint except those in `unknown` (it answers
 * with the BONK fixtures), the model API refuses every call (so a vet that reaches it shows up in
 * the log and costs nothing), and the RPC is `rpc`.
 */
export function openFetch(log: string[], opts: { unknown?: string[]; rpc?: ReturnType<typeof fakeRpc> } = {}) {
  const rpc = opts.rpc || fakeRpc();
  return async (input: any, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.url;
    log.push(url);
    if (url.includes("api.anthropic.com")) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "test: no model here" } }), { status: 400, headers: { "content-type": "application/json" } });
    if (url.includes("solana.com")) return rpc.handle(init);
    const path = url.split("?")[0];
    if ((opts.unknown || []).some((m) => path.includes(m))) return new Response(JSON.stringify(fx("unknown_token.json")), { status: 404 });
    if (/\/tokens\/multi\//.test(path)) return new Response(JSON.stringify({ data: [] }));
    if (/\/tokens\/[^/]+\/pools$/.test(path)) return new Response(JSON.stringify(fx("bonk_pools.json")));
    if (/\/tokens\/[^/]+\/info$/.test(path)) return new Response(JSON.stringify(fx("bonk_info.json")));
    if (/\/tokens\/[^/]+$/.test(path)) return new Response(JSON.stringify(fx("bonk_token.json")));
    return new Response("{}", { status: 404 });
  };
}

export const modelCalls = (log: string[]) => log.filter((u) => u.includes("api.anthropic.com")).length;

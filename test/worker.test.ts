import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { listVerdicts, vet, getVerdict, type Env } from "../src/index.js";
import { canonicalJson, parseMemo, sha256Hex } from "../src/memo.js";
import { BONK, fixtureFetch, scriptedModel, tu } from "./helpers.js";
import { sqlD1 } from "./d1.js";
import { getBase58Decoder } from "@solana/kit";

async function secret() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pk8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return getBase58Decoder().decode(new Uint8Array([...pk8.slice(-32), ...pub]));
}

const model = () =>
  scriptedModel([
    [tu("a", "get_token"), tu("b", "get_token_security")],
    [tu("c", "submit_verdict", { decision: "watch", confidence: 0.58, key_risks: ["x"], key_positives: ["y"], numbers_used: [{ label: "holders", value: 1015200, source: "get_token_security" }], rationale: "Mixed." })],
  ]);

afterEach(() => vi.unstubAllGlobals());

describe("worker", () => {
  it("vet: runs the agent, pre-registers the memo, stores a verifiable record, scores it", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", fixtureFetch(log));
    const { db, rows } = await sqlD1();
    const verdicts = () => rows();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await secret(), COINGECKO_API_KEY: "demo" } as unknown as Env;
    const events: any[] = [];
    const out = await vet(env, { mint: BONK }, (e) => void events.push(e), model().create);

    expect(out.signature).toBeTruthy();
    expect(out.explorer_url).toContain("?cluster=devnet");
    expect(out.memo_error).toBeNull();
    expect(verdicts().length).toBe(1);
    expect(verdicts()[0]).toMatchObject({ source: "user", channel: null, snap_24h_status: null });
    // The memo commits to the stored record.
    const memo = parseMemo(out.memo)!;
    expect(memo.hash).toBe(await sha256Hex(verdicts()[0].record_json));
    expect(JSON.parse(verdicts()[0].record_json).source).toBe("user");
    expect(memo.decision).toBe("watch");
    expect(new Set(events.map((e) => e.type))).toEqual(new Set(["start", "tool_call", "tool_result", "verdict", "registering", "registered"]));
    expect(events.at(-1).type).toBe("registered");
    expect(log.some((u) => u.startsWith("https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/"))).toBe(true);
    // The memo went out before the verdict was published.
    expect(events.findIndex((e) => e.type === "registering")).toBeLessThan(events.findIndex((e) => e.type === "registered"));

    const one = await getVerdict(env, out.id);
    expect(canonicalJson(JSON.parse(one!.record_json))).toBe(one!.record_json);
    const list = await listVerdicts(env);
    expect(list.verdicts[0].score.outcome).toBe("pending");
    expect(list.verdicts[0].h1.outcome).toBe("pending");
    expect(list.summary.total).toBe(1);
    expect(list.attribution).toMatch(/CoinGecko/);
  });

  it("stores the verdict with memo_error when no signer is set", async () => {
    vi.stubGlobal("fetch", fixtureFetch());
    const { db } = await sqlD1();
    const out = await vet({ DB: db } as unknown as Env, { mint: BONK }, () => {}, model().create);
    expect(out.signature).toBeNull();
    expect(out.memo_error).toMatch(/not set/);
  });

  it("HTTP: validates input, dedupes, serves MCP tools/list", async () => {
    vi.stubGlobal("fetch", fixtureFetch());
    const { db } = await sqlD1();
    const env = { DB: db, ASSETS: { fetch: async () => new Response("asset") } } as unknown as Env;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
    const bad = await worker.fetch(new Request("https://x/api/vet", { method: "POST", body: JSON.stringify({ mint: "nope" }) }), env, ctx);
    expect(bad.status).toBe(400);
    const nokey = await worker.fetch(new Request("https://x/api/vet", { method: "POST", body: JSON.stringify({ mint: BONK }) }), env, ctx);
    expect(nokey.status).toBe(502);
    expect((await nokey.json() as any).error).toMatch(/ANTHROPIC_API_KEY/);

    await vet(env, { mint: BONK }, () => {}, model().create);
    const again = await worker.fetch(new Request("https://x/api/vet", { method: "POST", body: JSON.stringify({ mint: BONK }) }), env, ctx);
    expect(((await again.json()) as any).reused).toBe(true);

    const mcp = await worker.fetch(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), env, ctx);
    const tools = ((await mcp.json()) as any).result.tools.map((t: any) => t.name);
    expect(tools).toEqual(["vet_call", "get_verdict", "list_verdicts"]);
    const init = await worker.fetch(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }), env, ctx);
    expect(init.status).toBe(202);
    const asset = await worker.fetch(new Request("https://x/"), env, ctx);
    expect(await asset.text()).toBe("asset");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMO_EXPIRED_AFTER_MS, UNKNOWN_TOKEN, USER_VETS_KEY } from "../src/constants.js";
import * as entry from "../src/index.js";
import worker, { bumpCounter, corsFor, factsForHash, getVerdict, listVerdicts, originAllowed, recheckMemos, registrationOf, vet, type Env } from "../src/index.js";
import { canonicalJson, parseMemo, sha256Hex } from "../src/memo.js";
import { MCP_TOOLS } from "../src/mcp.js";
import { MEMO_PENDING } from "../src/solana.js";
import { BONK, fakeRpc, fixtureFetch, modelCalls, openFetch, scriptedModel, someMint, testSecret, tu } from "./helpers.js";
import { sqlD1 } from "./d1.js";

const model = () =>
  scriptedModel([
    [tu("a", "get_token"), tu("b", "get_token_security")],
    [tu("c", "submit_verdict", { decision: "watch", confidence: 0.58, key_risks: ["x"], key_positives: ["y"], numbers_used: [{ label: "holders", value: 1015200, source: "get_token_security" }], rationale: "Mixed." })],
  ]);
const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`https://vetter.example${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

afterEach(() => vi.unstubAllGlobals());

describe("entry module", () => {
  it("exports only functions, classes and the default handler (the Workers runtime refuses anything else)", () => {
    for (const [name, value] of Object.entries(entry)) {
      if (name === "default") expect(Object.keys(value as object).sort()).toEqual(["fetch", "scheduled"]);
      else expect(typeof value, name).toBe("function");
    }
  });
});

describe("vet", () => {
  it("runs the agent, pre-registers the memo, stores a verifiable record, lists and scores it", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", fixtureFetch(log));
    const { db, rows } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret(), COINGECKO_API_KEY: "demo" } as unknown as Env;
    const events: any[] = [];
    const out = await vet(env, { mint: BONK }, (e) => void events.push(e), { create: model().create });

    expect(out.signature).toBeTruthy();
    expect(out.explorer_url).toContain("?cluster=devnet");
    expect(out).toMatchObject({ memo_error: null, registration: "confirmed", pre_registered: true });
    expect(rows().length).toBe(1);
    expect(rows()[0]).toMatchObject({ source: "user", channel: null, snap_24h_status: null });
    // The memo commits to the stored record.
    const memo = parseMemo(out.memo)!;
    expect(memo.hash).toBe(await sha256Hex(rows()[0].record_json));
    const record = JSON.parse(rows()[0].record_json);
    expect(record).toMatchObject({ source: "user", token_found: true, liquidity_usd: 1250000 });
    expect(memo.decision).toBe("watch");
    expect(log.some((u) => u.startsWith("https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/"))).toBe(true);

    const one = await getVerdict(env, out.id);
    expect(canonicalJson(JSON.parse(one!.record_json))).toBe(one!.record_json);
    // The tool data the numbers were checked against is stored, and its hash is inside the hashed record.
    expect(one!.steps.map((s: any) => s.tool)).toEqual(["get_token", "get_token_security"]);
    expect(one!.steps[1].facts.holders_count).toBe(1015200);
    expect(record.facts_sha256).toBe(await sha256Hex(canonicalJson(factsForHash(one!.steps))));
    expect(record.facts_sha256).not.toBe(await sha256Hex(canonicalJson(factsForHash([{ ...one!.steps[0] }, { ...one!.steps[1], facts: { ...one!.steps[1].facts, holders_count: 5 } }]))));

    const list = await listVerdicts(env, 50, "user");
    expect(list.verdicts).toHaveLength(1);
    expect(list.verdicts[0]).toMatchObject({ id: out.id, pre_registered: true, liquidity_usd: 1250000 });
    expect(list.verdicts[0].score.outcome).toBe("pending");
    expect(list.verdicts[0].h1.outcome).toBe("pending");
    expect(list.summary.total).toBe(1);
    expect(list.not_listed).toBe(0);
    expect(list.attribution).toMatch(/CoinGecko/);
    // A user's verdict is never on the vetter's own (default) record.
    expect((await listVerdicts(env)).verdicts).toHaveLength(0);
  });

  it("does not let the verdict out before the memo attempt has finished", async () => {
    vi.stubGlobal("fetch", fixtureFetch());
    const { db } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret() } as unknown as Env;
    const events: any[] = [];
    await vet(env, { mint: BONK }, (e) => void events.push(e), { create: model().create });
    const types = events.map((e) => e.type);
    expect(types.slice(-3)).toEqual(["registering", "verdict", "registered"]);
    expect(new Set(types)).toEqual(new Set(["start", "tool_call", "tool_result", "registering", "verdict", "registered"]));
    // Nothing sent up to and including "registering" carries the decision: not the verdict, not the memo text.
    const early = JSON.stringify(events.slice(0, types.indexOf("registering") + 1));
    expect(early).not.toMatch(/"decision"|callvetter:v1|Mixed\./);
    expect(events[types.indexOf("registering")]).toEqual({ type: "registering" });
  });

  it("holds the model's own notes back until after the memo attempt, like the verdict", async () => {
    vi.stubGlobal("fetch", fixtureFetch());
    const { db } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret() } as unknown as Env;
    const events: any[] = [];
    const talky = scriptedModel([
      [{ type: "text", text: "Looks like a rug already, leaning avoid." }, tu("a", "get_token"), tu("b", "get_token_security")],
      [{ type: "text", text: "This is a watch, I will submit watch." }, tu("c", "submit_verdict", { decision: "watch", confidence: 0.58, key_risks: ["x"], key_positives: ["y"], numbers_used: [], rationale: "Mixed." })],
    ]);
    await vet(env, { mint: BONK }, (e) => void events.push(e), { create: talky.create });
    const types = events.map((e) => e.type);
    const reg = types.indexOf("registering");
    // Tool calls stream live; both notes come after the memo attempt, in order, right before the verdict.
    expect(types.slice(0, reg)).toEqual(expect.arrayContaining(["tool_call", "tool_result"]));
    expect(types.slice(0, reg)).not.toContain("thinking");
    expect(types.slice(reg)).toEqual(["registering", "thinking", "thinking", "verdict", "registered"]);
    expect(events.filter((e) => e.type === "thinking").map((e) => e.text)).toEqual(["Looks like a rug already, leaning avoid.", "This is a watch, I will submit watch."]);
    expect(JSON.stringify(events.slice(0, reg + 1))).not.toMatch(/"decision"|callvetter:v1|avoid|submit watch|Mixed\./);
  });

  it("a verdict whose memo failed is stored and reachable by id, marked, and never on the track record", async () => {
    // The RPC refuses the send (what the public devnet RPC did to the first live run).
    const log: string[] = [];
    vi.stubGlobal("fetch", openFetch(log, { rpc: fakeRpc({ send: false }) }));
    const { db } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret() } as unknown as Env;
    const mint = someMint();
    const out = await vet(env, { mint }, () => {}, { create: model().create });
    expect(out).toMatchObject({ signature: null, registration: "none", pre_registered: false });
    expect(out.memo_error).toMatch(/sendTransaction HTTP 403/);
    const one = await getVerdict(env, out.id);
    expect(one).toMatchObject({ id: out.id, registration: "none", pre_registered: false, signature: null });
    for (const source of ["auto", "user"] as const) {
      const list = await listVerdicts(env, 50, source);
      expect(list.verdicts).toEqual([]);
      expect(list.summary.total).toBe(0);
    }
    expect((await listVerdicts(env, 50, "user")).not_listed).toBe(1);

    // No signer configured: same.
    const none = await vet({ DB: db } as unknown as Env, { mint: someMint() }, () => {}, { create: model().create });
    expect(none).toMatchObject({ signature: null, pre_registered: false });
    expect(none.memo_error).toMatch(/not set/);
    expect((await listVerdicts(env, 50, "user")).summary.total).toBe(0);
  });

  it("'sent, not yet confirmed' is not pre-registered until the cron sees it confirmed; an expired one never is", async () => {
    vi.stubGlobal("fetch", openFetch([], { rpc: fakeRpc({ status: () => null }) }));
    const { db, rows } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret() } as unknown as Env;
    const run = () => vet(env, { mint: someMint() }, () => {}, { create: model().create, sleep: async () => {} });
    const a = await run();
    const b = await run();
    for (const v of [a, b]) expect(v).toMatchObject({ memo_error: MEMO_PENDING, registration: "unconfirmed", pre_registered: false });
    expect(a.signature).toBeTruthy();
    expect((await listVerdicts(env, 50, "user")).verdicts).toEqual([]);

    // Later run: the cluster knows a's transaction, not b's; b is still young, so it stays pending.
    const calls: any[] = [];
    const rpc = (known: string[]) => async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      calls.push(body);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: body.params[0].map((s: string) => (known.includes(s) ? { confirmationStatus: "finalized", err: null } : null)) } }));
    };
    expect(await recheckMemos(env, Date.now(), rpc([a.signature!]))).toEqual({ pending: 2, confirmed: 1, failed: 0, expired: 0 });
    expect(calls).toHaveLength(1); // one RPC call for all pending memos
    expect(calls[0].params[1]).toEqual({ searchTransactionHistory: true });
    expect((await getVerdict(env, a.id))!).toMatchObject({ memo_error: null, registration: "confirmed", pre_registered: true });
    expect((await listVerdicts(env, 50, "user")).verdicts.map((v) => v.id)).toEqual([a.id]);

    // Ten minutes on, b's transaction has expired: marked, signature kept for the record, never listed.
    expect(await recheckMemos(env, Date.now() + MEMO_EXPIRED_AFTER_MS + 1000, rpc([]))).toEqual({ pending: 1, confirmed: 0, failed: 0, expired: 1 });
    const bRow = rows().find((r) => r.id === b.id)!;
    expect(bRow.signature).toBe(b.signature);
    expect(bRow.memo_error).toMatch(/never confirmed/);
    expect(registrationOf(bRow)).toBe("none");
    expect((await listVerdicts(env, 50, "user")).verdicts.map((v) => v.id)).toEqual([a.id]);
    // Nothing pending: no RPC call at all.
    expect(await recheckMemos(env, Date.now(), rpc([]))).toEqual({ pending: 0, confirmed: 0, failed: 0, expired: 0 });
    expect(calls).toHaveLength(2);
  });

  it("an RPC error while polling keeps the sent signature (pending), it does not mark the memo as failed", async () => {
    vi.stubGlobal("fetch", openFetch([], { rpc: fakeRpc({ status: () => new Response("busy", { status: 503 }) }) }));
    const { db } = await sqlD1();
    const out = await vet({ DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret() } as unknown as Env, { mint: someMint() }, () => {}, { create: model().create, sleep: async () => {} });
    expect(out.signature).toBeTruthy();
    expect(out).toMatchObject({ memo_error: MEMO_PENDING, registration: "unconfirmed" });
  });

  it("never stores or shows the channel text a caller typed; records the model that answered", async () => {
    vi.stubGlobal("fetch", openFetch([]));
    const { db, rows } = await sqlD1();
    const env = { DB: db, VETTER_SOLANA_SECRET_KEY: await testSecret(), ANTHROPIC_MODEL: "claude-sonnet-5-5" } as unknown as Env;
    const m = model();
    const create = async (p: any) => ({ ...(await m.create(p)), model: "claude-fallback-9" });
    const out = await vet(env, { mint: someMint(), channel: "visit scam.example now" }, () => {}, { create });
    // The model saw it, as untrusted context.
    expect(JSON.stringify(m.calls[0].messages)).toContain("scam.example");
    expect(m.calls[0].model).toBe("claude-sonnet-5-5");
    // Nothing stored or served contains it.
    expect(rows()[0].channel).toBeNull();
    expect(JSON.stringify(rows()[0])).not.toContain("scam.example");
    expect(JSON.stringify(await listVerdicts(env, 50, "user"))).not.toContain("scam.example");
    expect(JSON.stringify(await getVerdict(env, out.id))).not.toContain("scam.example");
    // The hashed record names the model that answered, not the one that was asked for.
    expect(out.verdict.model).toBe("claude-fallback-9");
    // An old row that still has user text in its channel column is listed without it.
    db.prepare("UPDATE verdicts SET channel = 'old text'").run();
    expect((await listVerdicts(env, 50, "user")).verdicts[0].channel).toBeNull();
  });
});

describe("track record", () => {
  async function seeded() {
    const d = await sqlD1();
    let n = 0;
    const ins = (o: { mint: string; decision?: string; source?: string; ageH: number; liq?: number | null; sig?: string | null; memoError?: string | null; s24?: string | null; p24?: number | null; l24?: number | null; channel?: string | null }) => {
      const id = `v${++n}`;
      d.raw.run(
        `INSERT INTO verdicts (id, mint, symbol, decision, confidence, price_usd, created_at, record_json, hash, memo, steps_json, signature, explorer_url, memo_error, source, channel, snap_24h_status, snap_24h_price, snap_24h_liquidity)
         VALUES (?, ?, 'X', ?, 0.7, 1, ?, ?, 'h', 'm', '[]', ?, 'https://explorer.solana.com/tx/s?cluster=devnet', ?, ?, ?, ?, ?, ?)`,
        [id, o.mint, o.decision ?? "avoid", new Date(Date.now() - o.ageH * 3600000).toISOString(), JSON.stringify(o.liq === undefined ? {} : { liquidity_usd: o.liq, token_found: true }), o.sig === undefined ? "sig" : o.sig, o.memoError ?? null, o.source ?? "auto", o.channel ?? null, o.s24 ?? null, o.p24 ?? null, o.l24 ?? null],
      );
      return id;
    };
    return { d, ins, env: { DB: d.db } as unknown as Env };
  }

  it("lists and scores only verdicts with a confirmed memo; the vetter's picks and users' calls are never mixed", async () => {
    vi.stubGlobal("fetch", openFetch([]));
    const { ins, env } = await seeded();
    const a1 = ins({ mint: "A1", ageH: 30, liq: 20000, s24: "ok", p24: 0.5, l24: 20000 }); // auto, right
    ins({ mint: "A2", ageH: 29, liq: 20000, sig: null, memoError: "Too many subrequests by single Worker invocation", s24: "ok", p24: 0.5, l24: 20000 }); // no memo
    ins({ mint: "A3", ageH: 28, liq: 20000, memoError: MEMO_PENDING, s24: "ok", p24: 0.5, l24: 20000 }); // not confirmed
    const u1 = ins({ mint: "U1", source: "user", ageH: 27, liq: 20000, s24: "ok", p24: 2, l24: 20000, channel: "demo" }); // user, wrong
    ins({ mint: "U2", source: "user", ageH: 26, sig: null, memoError: "Solana RPC getLatestBlockhash HTTP 403" }); // the first live run

    const auto = await listVerdicts(env); // the default view
    expect(auto.filter).toBe("auto");
    expect(auto.verdicts.map((v) => v.id)).toEqual([a1]);
    expect(auto.summary).toMatchObject({ total: 1, by_source: { auto: 1 }, h24: { scored: 1, right: 1, wrong: 0, avoid: { scored: 1, right: 1, hit_rate: null } } });
    expect(auto.not_listed).toBe(2);

    const user = await listVerdicts(env, 50, "user");
    expect(user.verdicts.map((v) => v.id)).toEqual([u1]);
    expect(user.summary).toMatchObject({ total: 1, by_source: { user: 1 }, h24: { scored: 1, right: 0, wrong: 1 } });
    expect(user.not_listed).toBe(1);
    expect(user.verdicts[0].channel).toBeNull();

    // Over HTTP: no source, or anything unknown, is the vetter's own record.
    for (const q of ["", "?source=all", "?source=auto"]) {
      const j: any = await (await worker.fetch(new Request(`https://vetter.example/api/verdicts${q}`), env, ctx)).json();
      expect(j.filter).toBe("auto");
      expect(j.verdicts.map((v: any) => v.id)).toEqual([a1]);
    }
    // An unregistered verdict is still reachable by id, and says what it is.
    const res = await worker.fetch(new Request(`https://vetter.example/api/verdicts/00000000-0000-0000-0000-000000000000`), env, ctx);
    expect(res.status).toBe(404);
  });

  it("one scored verdict per token; a token already under $1k at the verdict is not counted; liquidity must have fallen to be a drop", async () => {
    vi.stubGlobal("fetch", openFetch([]));
    const { ins, env } = await seeded();
    const first = ins({ mint: "SAME", source: "user", ageH: 40, liq: 20000, s24: "ok", p24: 0.4, l24: 20000 }); // scored: right
    const again = ins({ mint: "SAME", source: "user", ageH: 39, liq: 20000, s24: "ok", p24: 0.4, l24: 20000 }); // repeat
    const again2 = ins({ mint: "SAME", source: "user", ageH: 38, liq: 20000, s24: "ok", p24: 0.4, l24: 20000 }); // repeat
    const dead = ins({ mint: "DEAD", source: "user", ageH: 37, liq: 600, s24: "ok", p24: 1, l24: 200 }); // already under $1k: excluded
    const fell = ins({ mint: "FELL", source: "user", ageH: 36, liq: 1300, s24: "ok", p24: 1, l24: 900 }); // liquidity fell under $1k: a drop
    const old = ins({ mint: "OLD", source: "user", ageH: 35, s24: "ok", p24: 1, l24: 300 }); // liquidity at verdict unknown: low liquidity alone is not a drop
    const list = await listVerdicts(env, 50, "user");
    const by = Object.fromEntries(list.verdicts.map((v) => [v.id, v.h24.outcome]));
    expect(by).toEqual({ [first]: "right", [again]: "repeat", [again2]: "repeat", [dead]: "excluded", [fell]: "right", [old]: "wrong" });
    expect(list.summary.h24).toMatchObject({ scored: 3, right: 2, wrong: 1, repeat: 2, excluded: 1, base_rate_drop: { known: 3, dropped: 2 } });
    // Newest first in the table.
    expect(list.verdicts.map((v) => v.id)).toEqual([old, fell, dead, again2, again, first]);
  });
});

describe("HTTP: limits on vets", () => {
  const httpEnv = async (extra: Partial<Env> = {}) => {
    const d = await sqlD1();
    const env = { DB: d.db, ASSETS: { fetch: async () => new Response("asset") }, ANTHROPIC_API_KEY: "test-key", VET_DEDUPE_MINUTES: "0", ...extra } as unknown as Env;
    return { d, env };
  };
  const statuses = (rs: Response[]) => rs.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {} as Record<number, number>);

  it("validates input, needs a model key, dedupes, serves MCP tools/list and assets", async () => {
    vi.stubGlobal("fetch", fixtureFetch());
    const { db } = await sqlD1();
    const env = { DB: db, ASSETS: { fetch: async () => new Response("asset") } } as unknown as Env;
    const bad = await worker.fetch(post("/api/vet", { mint: "nope" }), env, ctx);
    expect(bad.status).toBe(400);
    const nokey = await worker.fetch(post("/api/vet", { mint: BONK }), env, ctx);
    expect(nokey.status).toBe(502);
    expect(((await nokey.json()) as any).error).toMatch(/ANTHROPIC_API_KEY/);

    await vet(env, { mint: BONK }, () => {}, { create: model().create });
    const again = await worker.fetch(post("/api/vet", { mint: BONK }), env, ctx);
    expect(((await again.json()) as any).reused).toBe(true);

    const mcp = await worker.fetch(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }), env, ctx);
    const tools = ((await mcp.json()) as any).result.tools.map((t: any) => t.name);
    expect(tools).toEqual(["vet_call", "get_verdict", "list_verdicts"]);
    const init = await worker.fetch(post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }), env, ctx);
    expect(init.status).toBe(202);
    const asset = await worker.fetch(new Request("https://vetter.example/"), env, ctx);
    expect(await asset.text()).toBe("asset");
    // The tool description names all four answers and how an unconfirmed memo is treated.
    expect(MCP_TOOLS[0].description).toMatch(/pass, watch, avoid or abstain/);
    expect(MCP_TOOLS[0].description).toMatch(/never listed or scored/);
  });

  it("the per-IP counter is one atomic statement: a parallel burst cannot pass the limit", async () => {
    const { d } = await httpEnv();
    const counts = await Promise.all(Array.from({ length: 40 }, () => bumpCounter(d.db, "1.2.3.4", 3600)));
    expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(await bumpCounter(d.db, "1.2.3.4", 7200)).toBe(1); // a new window starts again at 1
    expect(await bumpCounter(d.db, "5.6.7.8", 7200)).toBe(1);
    expect(d.rows("SELECT * FROM rate ORDER BY key")).toEqual([
      { key: "1.2.3.4", count: 1, window_start: 7200 },
      { key: "5.6.7.8", count: 1, window_start: 7200 },
    ]);
  });

  it("40 parallel vets from one address: exactly VET_RATE_LIMIT_PER_HOUR reach the model, the rest get 429", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", openFetch(log));
    const { env } = await httpEnv({ VET_RATE_LIMIT_PER_HOUR: "10" } as any);
    const rs = await Promise.all(Array.from({ length: 40 }, () => worker.fetch(post("/api/vet", { mint: someMint() }, { "cf-connecting-ip": "9.9.9.9" }), env, ctx)));
    expect(statuses(rs)).toEqual({ 429: 30, 502: 10 }); // 502: the test's model API refuses
    expect(modelCalls(log)).toBe(10);
    // Later requests in the same hour stay refused; the streaming path has the same gate.
    const later = await worker.fetch(post("/api/vet?stream=1", { mint: someMint() }, { "cf-connecting-ip": "9.9.9.9" }), env, ctx);
    expect(later.status).toBe(429);
    expect(modelCalls(log)).toBe(10);
  });

  it("the daily cap on user vets holds against a burst from many addresses; the bearer token is exempt", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", openFetch(log));
    const { d, env } = await httpEnv({ USER_VETS_PER_DAY: "5", VET_API_TOKEN: "owner-token" } as any);
    const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => worker.fetch(post("/api/vet", { mint: someMint() }, { "cf-connecting-ip": `10.0.0.${i}` }), env, ctx)));
    expect(statuses(rs)).toEqual({ 429: 35, 502: 5 });
    expect(modelCalls(log)).toBe(5);
    const refused: any = await rs.find((r) => r.status === 429)!.json();
    expect(refused.error).toMatch(/daily limit/);
    expect(d.rows(`SELECT count FROM rate WHERE key = '${USER_VETS_KEY}'`)[0].count).toBe(40);
    // MCP goes through the same gate.
    const mcp: any = await (await worker.fetch(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vet_call", arguments: { mint: someMint() } } }, { "cf-connecting-ip": "10.0.1.1" }), env, ctx)).json();
    expect(mcp.result.isError).toBe(true);
    expect(mcp.result.content[0].text).toMatch(/daily limit/);
    expect(modelCalls(log)).toBe(5);
    // The owner's bot is not a visitor.
    const owner = await worker.fetch(post("/api/vet", { mint: someMint() }, { authorization: "Bearer owner-token" }), env, ctx);
    expect(owner.status).toBe(502);
    expect(modelCalls(log)).toBe(6);
    // A wrong token is a visitor.
    expect((await worker.fetch(post("/api/vet", { mint: someMint() }, { authorization: "Bearer guess", "cf-connecting-ip": "10.0.2.2" }), env, ctx)).status).toBe(429);
  });

  it("a mint CoinGecko does not know: 'unknown token', no model call, nothing stored, no daily slot used", async () => {
    const log: string[] = [];
    const ghost = someMint();
    vi.stubGlobal("fetch", openFetch(log, { unknown: [ghost] }));
    const { d, env } = await httpEnv();
    for (const path of ["/api/vet", "/api/vet?stream=1"]) {
      const res = await worker.fetch(post(path, { mint: ghost }), env, ctx);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: UNKNOWN_TOKEN, unknown_token: true });
    }
    const mcp: any = await (await worker.fetch(post("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "vet_call", arguments: { mint: ghost } } }), env, ctx)).json();
    expect(mcp.result).toMatchObject({ isError: true, content: [{ text: UNKNOWN_TOKEN }] });
    expect(modelCalls(log)).toBe(0);
    expect(d.rows()).toEqual([]);
    expect(d.rows(`SELECT * FROM rate WHERE key = '${USER_VETS_KEY}'`)).toEqual([]);
    // One CoinGecko call in all: the answer is cached for a minute.
    expect(log.filter((u) => u.includes(ghost))).toHaveLength(1);
    // The scheduled path refuses it too, before any model call.
    await expect(vet(env, { mint: ghost, source: "auto" }, () => {}, { create: model().create })).rejects.toThrow(/unknown token/);
  });

  it("MCP: a batch may hold one vet_call and runs in order; 40 vet_calls in one request start nothing", async () => {
    const log: string[] = [];
    vi.stubGlobal("fetch", openFetch(log));
    const { d, env } = await httpEnv();
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "vet_call", arguments: { mint: someMint() } } });
    const many = await worker.fetch(post("/mcp", Array.from({ length: 40 }, (_, i) => call(i))), env, ctx);
    expect(many.status).toBe(400);
    expect(((await many.json()) as any).error.message).toMatch(/at most 20 messages/);
    const two = await worker.fetch(post("/mcp", [call(1), call(2)]), env, ctx);
    expect(two.status).toBe(400);
    expect(((await two.json()) as any).error.message).toMatch(/at most one vet_call/);
    expect(modelCalls(log)).toBe(0);
    expect(d.rows("SELECT * FROM rate")).toEqual([]);

    const one = await worker.fetch(post("/mcp", [{ jsonrpc: "2.0", id: "a", method: "tools/list" }, call(3), { jsonrpc: "2.0", id: "c", method: "ping" }]), env, ctx);
    const outs: any[] = await one.json();
    expect(outs.map((o) => o.id)).toEqual(["a", 3, "c"]);
    expect(outs[1].result.isError).toBe(true); // reached the (refusing) test model: one vet, one model call
    expect(modelCalls(log)).toBe(1);
  });

  it("CORS: another site's page cannot start a vet; the site's own page, non-browser clients and read-only GETs work", async () => {
    vi.stubGlobal("fetch", openFetch([]));
    const { env } = await httpEnv();
    const foreign = { origin: "https://evil.example" };
    const own = { origin: "https://vetter.example" };
    const res = await worker.fetch(post("/api/vet", { mint: "nope" }, foreign), env, ctx);
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const pre = await worker.fetch(new Request("https://vetter.example/api/vet", { method: "OPTIONS", headers: { ...foreign, "access-control-request-method": "POST" } }), env, ctx);
    expect(pre.status).toBe(403);
    expect(pre.headers.get("access-control-allow-origin")).toBeNull();
    // MCP from another site's page: listing tools and reading verdicts work, vet_call is refused before anything runs.
    const log: string[] = [];
    vi.stubGlobal("fetch", openFetch(log));
    const mcpPre = await worker.fetch(new Request("https://vetter.example/mcp", { method: "OPTIONS", headers: { ...foreign, "access-control-request-method": "POST" } }), env, ctx);
    expect(mcpPre.status).toBe(204);
    const mcp = await worker.fetch(
      post(
        "/mcp",
        [
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_verdicts", arguments: {} } },
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vet_call", arguments: { mint: BONK } } },
        ],
        foreign,
      ),
      env,
      ctx,
    );
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get("access-control-allow-origin")).toBe("*");
    const [list, read, start]: any[] = await mcp.json();
    expect(list.result.tools).toHaveLength(MCP_TOOLS.length);
    expect(read.result.isError).toBeUndefined();
    expect(start.result).toMatchObject({ isError: true, content: [{ text: "cross-origin requests may not start a vet" }] });
    expect(log).toEqual([]); // no CoinGecko call, no model call
    // Same origin (the site's own page): handled, and never answered with "*".
    const mine = await worker.fetch(post("/api/vet", { mint: "nope" }, own), env, ctx);
    expect(mine.status).toBe(400);
    expect(mine.headers.get("access-control-allow-origin")).toBe("https://vetter.example");
    // No Origin header (curl, the bot, an MCP client): handled, the origin rule does not apply.
    const tool = await worker.fetch(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }), env, ctx);
    expect(tool.status).toBe(200);
    expect(tool.headers.get("access-control-allow-origin")).toBe("*");
    // Read-only endpoints stay open to any origin.
    const get = await worker.fetch(new Request("https://vetter.example/api/verdicts", { headers: foreign }), env, ctx);
    expect(get.status).toBe(200);
    expect(get.headers.get("access-control-allow-origin")).toBe("*");
    // ALLOWED_ORIGINS lets a named site in.
    const env2 = { ...env, ALLOWED_ORIGINS: "https://agentakratos.com, https://evil.example/" } as Env;
    const req = post("/api/vet", { mint: "nope" }, foreign);
    expect(originAllowed(req, env2)).toBe(true);
    expect(corsFor(req, env2)).toEqual({ "access-control-allow-origin": "https://evil.example", vary: "origin" });
    expect((await worker.fetch(req, env2, ctx)).status).toBe(400);
    expect(originAllowed(post("/api/vet", {}, { origin: "null" }), env2)).toBe(false);
  });
});

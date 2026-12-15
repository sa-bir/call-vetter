# Call Vetter by Akratos

**An AI agent that vets Solana token "calls" with CoinGecko onchain data, says when it doesn't know, and writes every verdict to Solana before anyone sees it, so its track record can't be edited.**

Telegram call channels post a token mint and thousands of people (and auto-trading bots) buy within seconds. Most calls are noise, some are rugs, and every channel claims a great hit rate. Call Vetter gives a second opinion in about 30 seconds:

- **pass / watch / avoid / abstain**, with a calibrated confidence, the key risks and positives, and **the exact numbers it relied on**;
- **abstain** when CoinGecko has no data, the pool is minutes old with no history, or the signals contradict each other. A wrong confident call is the worst outcome for someone about to buy, so honest abstention is a feature;
- each verdict is **pre-registered on Solana** (SPL Memo, devnet) with a SHA-256 of the full verdict record, then a public **scorecard** re-prices every past call with CoinGecko and scores it. Anyone can check the agent's record against onchain timestamps.

Built for the CoinGecko x Superteam **Long Tail** hackathon, AI Agents track.

**Live:** https://call-vetter.sabirweb3.workers.dev · [scorecard](https://call-vetter.sabirweb3.workers.dev/scorecard.html) · example verdict with onchain proof: [a 30-second-old pump.fun token, abstained](https://call-vetter.sabirweb3.workers.dev/verdict.html?id=059aff47-864e-402f-a2b8-71d2748ad3dc) ([memo on Solana devnet](https://explorer.solana.com/tx/4LTtGfHxk4NP9vLBU3WZD4PqVsvvQHP1uFEqi8jbrt9foebkbS43UYMkYxPRCeJww3L8M2QYvk11oRQxw2fYbhmi?cluster=devnet))

> Not financial advice. This is a risk screen with a public track record, and it can be wrong.

---

## How it works

```
 mint (+ channel, call time)
        │
        ▼
 ┌──────────────────────────── Cloudflare Worker ────────────────────────────┐
 │                                                                           │
 │  Agent loop (Claude, Messages API, tool use)                               │
 │    Claude picks tools ──► CoinGecko onchain API ──► compact facts          │
 │      get_token            /onchain/networks/solana/tokens/{mint}           │
 │      get_token_pools      .../tokens/{mint}/pools                          │
 │      get_token_security   .../tokens/{mint}/info                           │
 │      get_pool_trades      .../pools/{pool}/trades                          │
 │      get_pool_ohlcv       .../pools/{pool}/ohlcv/minute|hour               │
 │      get_market_context   .../trending_pools | new_pools                   │
 │    Claude calls submit_verdict (strict JSON schema)                        │
 │                                                                           │
 │  Code checks (not the model)                                              │
 │    every cited number must match a value CoinGecko returned               │
 │    no CoinGecko record / all calls failed ─► abstain                       │
 │    "pass" blocked by active freeze authority, honeypot flag, <$5k liq      │
 │                                                                           │
 │  Pre-register ─► SHA-256(canonical record) ─► SPL Memo tx on devnet        │
 │  Store (D1)   ─► then stream the verdict + explorer link to the user       │
 └───────────────────────────────────────────────────────────────────────────┘
        │                                         │
        ▼                                         ▼
  Live UI: each tool call and the        Scorecard: past verdicts re-priced via
  number it got, then the verdict        /tokens/multi, scored right/wrong/flat,
  card with the memo link                each linked to its memo transaction
```

The front end streams the agent's work as it happens (NDJSON): you see each CoinGecko call, the endpoint, the headline numbers it returned and how long it took, then the verdict. Nothing is hidden behind "the AI says so".

### Why the numbers can be trusted

The model must list `numbers_used` with the tool each came from. The Worker collects every number that the CoinGecko tools returned and checks each citation (within 1%, also allowing ratio vs percent). One invented number lowers confidence; if most are invented, the verdict becomes **abstain**. The card marks each number "matched" or "not in data", and shows any change the code made to the model's verdict ("model said pass @ 0.78; pass not allowed: freeze authority is active").

---

## How the CoinGecko API is used

All market data comes from CoinGecko's onchain DEX API (GeckoTerminal data), network `solana`. Each endpoint is a tool the agent chooses to call; the Worker turns the JSON:API response into a compact set of facts (`src/coingecko.ts`).

| Endpoint | Tool | What the verdict uses it for |
|---|---|---|
| `GET /onchain/networks/solana/tokens/{mint}` | `get_token` | Does CoinGecko know the token at all (404 ⇒ abstain). Price at verdict (stored in the memo), FDV, market cap, total liquidity across pools, 24h volume. Liquidity vs FDV is the first rug signal. |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `get_token_security` | Mint and freeze authority (active authority ⇒ the issuer can print or freeze), honeypot flag, holder count, top-10 holder share, developer holding, launchpad graduation, GeckoTerminal trust score, socials. |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | `get_token_pools` | Every pool: DEX, **pool age**, liquidity, price change and volume per window (5m/1h/6h/24h), buys vs sells and **unique buyers vs sellers** per window, locked liquidity. Side-aware: when the token is the pool's quote token, buys and sells are inverted. |
| `GET /onchain/networks/solana/pools/{pool}/trades` | `get_pool_trades` | Latest ~300 trades: buy/sell split by count and USD, unique wallets, largest buy and sell, **share of selling from the top 3 sellers** (a few wallets dumping into the call), sells over $1k. Buy/sell is recomputed from the token flow. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=60` | `get_pool_ohlcv` | For pools under a day old: momentum right now, drawdown from the high, whether volume is concentrated in the last 15 minutes (a pump in progress). |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=48` | `get_pool_ohlcv` | For older pools: 2-day trend and drawdown. |
| `GET /onchain/networks/solana/trending_pools`, `/new_pools` | `get_market_context` | Optional baseline: median liquidity and 24h change of what's trending or new, and whether the called token is among them. |
| `GET /onchain/networks/solana/tokens/multi/{mints}` | scorecard | Re-prices up to 30 verdicts in one call, for the track record. |
| `GET /onchain/networks/solana/new_pools` | `/api/fresh` | The "a pool launched minutes ago" demo button: picks the newest real Solana pool. |

Keys: `COINGECKO_API_KEY` (Demo, header `x-cg-demo-api-key`, base `https://api.coingecko.com/api/v3/onchain`) or `COINGECKO_PRO_API_KEY` (Pro, `x-cg-pro-api-key`, `https://pro-api.coingecko.com/api/v3/onchain`). Without a key the Worker falls back to the keyless GeckoTerminal API (`https://api.geckoterminal.com/api/v2`, same JSON) for development; the UI and every verdict record show which source was used. Responses are cached at the edge (Cache API, 30 s – 10 min per endpoint) and 429s are retried with backoff, to stay inside Demo rate limits.

---

## How Solana is used

1. **Pre-registration.** Before the verdict is shown, the Worker builds the verdict record (decision, confidence, mint, price at verdict, time, model, rationale, risks, numbers, code adjustments), serialises it as canonical JSON (keys sorted), hashes it with SHA-256, and sends an **SPL Memo** transaction (program `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) on **devnet** from a server keypair:

   ```
   callvetter:v1 avoid c=0.72 mint=<mint> t=<unix time> p=<price usd> h=<sha256 of the record>
   ```

   The transaction is built and signed with `@solana/kit` inside the Worker (WebCrypto Ed25519), sent over JSON-RPC, and confirmed before the verdict is stored and streamed. The UI links to `https://explorer.solana.com/tx/<sig>?cluster=devnet`.

2. **Verification, without trusting this site.** `verdict.html?id=…` hashes the stored record in your browser, reads the transaction from devnet RPC, and checks that (a) the hash matches the memo, (b) the memo text is in the transaction's logs, (c) the block time is when the verdict says it was made. The same check runs from a terminal:

   ```
   node scripts/verify.mjs https://<worker-host> <verdict-id>
   ```

   Because the hash covers the whole record, the decision, confidence and price can't be changed after the fact, and a verdict can't be back-dated. The memo signer's address is shown at `/api/health`, so anyone can list every memo it ever sent in the explorer and spot a deleted verdict.

3. **Scorecard.** `/scorecard.html` lists every verdict with the price then (from the memo), the price now (CoinGecko), the change, and the outcome. Rules (`src/scorecard.ts`), applied after 1 hour:
   - **avoid** is right if the price fell ≥ 20 % or liquidity fell under $1k (or CoinGecko no longer lists it); wrong if it rose ≥ 20 %.
   - **pass** is right at ≥ +10 %; wrong at ≤ −20 % or a liquidity collapse.
   - otherwise flat. **watch** and **abstain** are shown, not scored. Hit rate = right / (right + wrong), with average confidence when right vs wrong (calibration at a glance) and the abstain rate.

Devnet is used so judges can run it for free; switching `SOLANA_RPC_URL` to a mainnet RPC (and funding the key) pre-registers on mainnet with no code change.

---

## Run it

Requirements: Node 20.18+, a Cloudflare account (free plan is fine), an Anthropic API key, a CoinGecko Demo key (free) and the Solana CLI or a browser for the devnet faucet.

```bash
git clone <this repo> call-vetter && cd call-vetter
npm install
npm test                      # 38 offline tests, recorded CoinGecko fixtures, scripted model

# 1. Database
npx wrangler login
npx wrangler d1 create call-vetter          # paste the printed database_id into wrangler.toml
npx wrangler d1 migrations apply call-vetter --remote

# 2. Memo keypair (devnet)
npm run keygen                               # writes call-vetter-keypair.json (git-ignored), prints the address
solana airdrop 1 <address> --url devnet      # or paste the address at https://faucet.solana.com

# 3. Secrets (never in files)
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put COINGECKO_API_KEY             # or COINGECKO_PRO_API_KEY
npx wrangler secret put VETTER_SOLANA_SECRET_KEY < call-vetter-keypair.json
npx wrangler secret put VET_API_TOKEN                 # optional, see "API"

# 4. Deploy
npx wrangler deploy
curl https://call-vetter.<you>.workers.dev/api/health
```

Local: copy the settings you need from `.env.example` into `.dev.vars`, then `npx wrangler d1 migrations apply call-vetter --local && npx wrangler dev`.

Every setting, its default and what it does is in [`.env.example`](.env.example). Non-secret defaults are in `wrangler.toml` `[vars]`: model `claude-sonnet-5-5`, effort `medium`, devnet RPC, 10 vets per IP per hour, 10-minute dedupe per mint.

### The model

The agent runs on the Anthropic Messages API with tool use (`@anthropic-ai/sdk`), model `claude-sonnet-5-5` by default (`ANTHROPIC_MODEL`), adaptive thinking at effort `medium` (`ANTHROPIC_EFFORT`). Tool definitions use `strict: true`, `tool_choice` is `auto`, the system prompt is cached, and thinking blocks are passed back unchanged between turns. Server-side refusal fallback is on (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`); set `ANTHROPIC_FALLBACKS=off` to send plain requests. The loop is capped at 10 model turns and 8 data calls; if no valid verdict arrives, the result is abstain.

---

## API (for the Akratos bot and other agents)

| Method | Path | |
|---|---|---|
| `POST` | `/api/vet` | Body `{"mint": "...", "channel": "optional", "called_at": "optional ISO time"}`. Returns the verdict JSON. With `?stream=1` or `Accept: application/x-ndjson`, streams events (`start`, `tool_call`, `tool_result`, `thinking`, `verdict`, `registering`, `registered`, `error`). |
| `GET` | `/api/verdicts?limit=50` | Track record: verdicts, current price, score, summary. |
| `GET` | `/api/verdicts/{id}` | One verdict with `record_json` (exactly what was hashed), `hash`, `memo`, `signature`, data steps. |
| `GET` | `/api/fresh` | The newest Solana pool's token from CoinGecko `new_pools`. |
| `GET` | `/api/health` | Model, data source, memo signer address, cluster. No secrets. |
| `POST` | `/mcp` | MCP server (Streamable HTTP, JSON responses): tools `vet_call`, `get_verdict`, `list_verdicts`. |

```bash
curl -s https://<host>/api/vet -H 'content-type: application/json' \
  -H 'authorization: Bearer <VET_API_TOKEN>' \
  -d '{"mint":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263","channel":"example-calls"}'
```

Response (shape):

```json
{
  "id": "…uuid…", "mint": "…", "symbol": "Bonk",
  "verdict": { "decision": "watch", "confidence": 0.6, "price_usd": 0.00000178, "rationale": "…",
               "key_risks": ["…"], "key_positives": ["…"],
               "numbers_used": [{"label": "top 10 holders %", "value": 40.34, "source": "get_token_security"}],
               "adjustments": [], "unverified_numbers": [], "model_decision": "watch", "model_confidence": 0.6, "…": "…" },
  "hash": "…64 hex…", "memo": "callvetter:v1 watch c=0.60 …",
  "signature": "…", "explorer_url": "https://explorer.solana.com/tx/…?cluster=devnet", "memo_error": null
}
```

A mint vetted in the last `VET_DEDUPE_MINUTES` returns the stored verdict with `"reused": true` (also keeps the scorecard from being padded with repeats). Callers with `Authorization: Bearer <VET_API_TOKEN>` skip the per-IP limit.

Akratos integration (planned, not in this repo): when a picked caller posts a mint, the bot calls `/api/vet` in parallel with nothing on the auto-buy path, and shows the verdict on the trade card; users can then choose to skip `avoid` calls. MCP clients (Claude, ChatGPT and others) can add `https://<host>/mcp` as a connector.

---

## Project layout

```
src/index.ts        Worker routes, vet flow (agent → hash → memo → D1), scorecard, rate limit, dedupe
src/agent.ts        Agent loop and system prompt (Claude client injected)
src/tools.ts        Tool definitions, tool runner, live-step headlines
src/coingecko.ts    CoinGecko client (Demo / Pro / keyless), cache, response → facts
src/verdict.ts      Verdict schema (strict tool), parsing, number provenance, guards
src/memo.ts         Canonical JSON, SHA-256, memo format
src/solana.ts       Memo transaction (@solana/kit), JSON-RPC send + confirm
src/scorecard.ts    Outcome rules and summary
src/mcp.ts          Minimal MCP server
public/             index.html (vet), scorecard.html, verdict.html (verify), style.css, app.js, common.js
migrations/         D1 schema
scripts/            keygen.mjs, verify.mjs
test/               vitest suites + CoinGecko fixtures recorded with curl (test/fixtures)
```

## Tests

`npm test` runs offline: CoinGecko responses recorded with curl on 2026-12-15 (BONK, a pump.fun token minutes after launch, trending and new pools, a 404), a scripted stand-in for the Claude API, and a fake Solana RPC. They cover the fact extraction, the agent loop (tool order, results returned in one message, retry on an invalid verdict, abstain on no verdict or unknown token, bad tool arguments), the provenance and guard checks, the memo hash and the signed transaction's layout, and the Worker flow end to end (memo hash equals the stored record's hash; the memo is sent before the verdict is published).

## Limitations

- **Tried end to end on 2026-12-15** with live Claude (claude-sonnet-5-5), a CoinGecko Demo key and devnet memos: BONK → pass 0.55 in about 10 s; a pump.fun token 30 s after its pool opened → abstain, memo confirmed one second later, and the in-browser verification passes. The public devnet RPC (api.devnet.solana.com) refuses Cloudflare Workers, so `SOLANA_RPC_URL` must point at an RPC provider's devnet endpoint.
- The scorecard re-prices at "now", not at a fixed horizon; a 24h snapshot job would make scores comparable.
- CoinGecko's onchain data lags the chain by seconds to minutes; a call vetted in its first minute may see no pool yet (the agent abstains).
- Holder data is missing for many fresh tokens; the agent is told to treat missing data as missing, not as safe.
- The memo proves when a verdict was made and that it wasn't changed; it can't prove a verdict was never made and withheld, except that the signer's full memo history is public.
- Free Workers plan: 10 ms CPU per request is tight for signing plus JSON work; the paid plan (or a lighter model effort) is safer under load.
- Rate limits: one vet costs 4–8 CoinGecko calls; the Demo plan's limits bound throughput. The edge cache and dedupe help.

## Provenance

Built from 1 December 2026 for the Long Tail hackathon. New code, separate from the Akratos Telegram bot (it shares only the idea and the name); nothing here is copied from the bot's repository.

## Attribution

Market data provided by [CoinGecko](https://www.coingecko.com) via the CoinGecko onchain DEX API (GeckoTerminal). Shown on every page that displays data. Solana memos use the SPL Memo program.

## License

MIT

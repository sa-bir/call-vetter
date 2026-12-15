# Call Vetter by Akratos

**An AI agent that vets Solana token "calls" with CoinGecko onchain data, says when it doesn't know, and pre-registers its verdicts on Solana before the outcome is known. Only verdicts with a confirmed memo are listed and scored, so its track record can't be edited.**

Telegram call channels post a token mint and thousands of people (and auto-trading bots) buy within seconds. Most calls are noise, some are rugs, and every channel claims a great hit rate. Call Vetter gives a second opinion in about 30 seconds:

- one of four answers, **pass, watch, avoid or abstain**, with a confidence, the key risks and positives, and **the exact numbers it relied on**;
- **abstain** when CoinGecko has no data, the pool is minutes old with no history, or the signals contradict each other. A wrong confident call is the worst outcome for someone about to buy, so honest abstention is a feature;
- each verdict is **pre-registered on Solana**: a memo (SPL Memo, devnet) with a SHA-256 of the full verdict record is sent before the outcome is known and before you see the verdict. A public **scorecard** then scores it on the token's CoinGecko price **24 hours later**: pass and avoid are scored right or wrong, watch and abstain are not scored. **Only verdicts with a confirmed memo are listed and scored**; if the memo could not be sent or confirmed, the verdict is shown to the person who asked, marked "not pre-registered: excluded from the scorecard", and stays off the record. Anyone can check the record against onchain timestamps;
- the track record **grows on its own**: every 2 hours the vetter picks one Solana token nobody asked about (in turn a pool 10–120 minutes old with real trading, then a trending pool, both from CoinGecko) and vets it the same way. Those picks are the scorecard's default view and headline numbers; calls submitted by visitors are kept on a separate tab and never mixed in.

Built for the CoinGecko x Superteam **Long Tail** hackathon, AI Agents track.

**Live:** https://call-vetter.sabirweb3.workers.dev · [scorecard](https://call-vetter.sabirweb3.workers.dev/scorecard.html) · example verdict with onchain proof: [a 30-second-old pump.fun token, abstained](https://call-vetter.sabirweb3.workers.dev/verdict.html?id=059aff47-864e-402f-a2b8-71d2748ad3dc) ([memo on Solana devnet](https://explorer.solana.com/tx/4LTtGfHxk4NP9vLBU3WZD4PqVsvvQHP1uFEqi8jbrt9foebkbS43UYMkYxPRCeJww3L8M2QYvk11oRQxw2fYbhmi?cluster=devnet))

![A verdict: the numbers the agent cited, checked against CoinGecko, pre-registered on Solana](docs/verdict.jpg)

![Verify it yourself: the browser re-hashes the record and reads the memo from Solana](docs/verify.jpg)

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
 │    token unknown to CoinGecko ─► "unknown token", no model call           │
 │    each number in numbers_used must match the named tool's data (1%)      │
 │    figures in the rationale / risks / positives get the same check        │
 │    all data calls failed ─► abstain                                        │
 │    "pass" needs token + security data, authorities revoked, no honeypot   │
 │    flag, >= $5k liquidity; otherwise ─► watch                              │
 │                                                                           │
 │  Pre-register ─► SHA-256(canonical record) ─► SPL Memo tx on devnet        │
 │  Store (D1)   ─► only then send the verdict + explorer link to the user    │
 │  Memo not confirmed ─► marked "not pre-registered", left off the record   │
 └───────────────────────────────────────────────────────────────────────────┘
        │                                         │
        ▼                                         ▼
  Live UI: each tool call and the        Scorecard: verdicts with a confirmed
  number it got, then the verdict        memo, scored on the +24h CoinGecko
  card with the memo link                price, each linked to its memo tx

 Cron (every 15 min) ─► every 2h first: vet 1 token from new_pools / trending_pools
                    │   (same agent, guards and memo as a user's call; source "auto")
                    └─► then +1h / +24h price snapshots (/tokens/multi, batched)
                        and a re-check of memos sent but not yet confirmed
```

The front end streams the agent's work as it happens (NDJSON): you see each CoinGecko call, the endpoint, the headline numbers it returned and how long it took. The verdict and the agent's own notes (the `thinking` events, which may state the decision in words) are sent only after the memo attempt has finished: both come after `registering`, and nothing before it carries the decision. Nothing is hidden behind "the AI says so".

### What the code checks about the numbers

The model must list `numbers_used`, each with the tool it came from. The Worker checks them itself (`src/verdict.ts`); this is exactly what is checked:

- **`numbers_used`.** Each value is compared with the numbers returned by the tool named in its `source` (with all tools' numbers only when the source names no tool). It matches when it is within 1 % of one of them, relative: there is no absolute allowance, so a price of 0.0000018 is checked as strictly as 1,800,000, and 0 only matches 0. One exception: a share a tool returned as a fraction between 0 and 1 may be cited as a percent. A number citing a tool that was not called does not match.
- **Figures in the rationale, key risks and key positives.** Every figure with a `$` or `%` sign, a k/M/B suffix, a decimal point or four or more digits is extracted and compared, by size, with all the numbers the tools returned. It matches within 1 %, or when a returned value rounds to it at the precision written ("about $2k" for 2,418; never looser than 25 % of the figure). Not checked: plain small counts ("top 10", "3 sellers", "24 hours"), time windows ("5m"), dates and times.
- **What a miss costs.** Each unverified number, cited or in the text, is listed on the card ("Code checks changed the model's verdict") and lowers confidence by 0.10, up to 0.30 in total. If more than half of `numbers_used` is unverified, or the verdict cites no numbers at all, it becomes **abstain**.
- **Hard guards on pass.** A **pass** stands only if `get_token` and `get_token_security` both returned data, the mint and freeze authorities are both revoked, there is no honeypot flag, and liquidity is known and at least $5k. Otherwise the code turns it into **watch** and says why. The model choosing not to call a tool therefore cannot produce a pass.

"matched" on the card is the Worker's own check. So that a reader can redo it, the tool outputs the numbers were checked against are stored with the verdict (`steps[].facts` in `GET /api/verdicts/{id}`, shown on the verify page) and their SHA-256 is a field of the hashed record (`facts_sha256`), so the memo commits to that data too. Verdicts made before this version was deployed (the first ones, on 15 December 2026) do not have it, and the verify page says so. The code cannot tell whether a figure is used in the right sense (a real number under the wrong label from the same tool still matches).

---

## How the CoinGecko API is used

All market data comes from CoinGecko's onchain DEX API (GeckoTerminal data), network `solana`. Each endpoint is a tool the agent chooses to call; the Worker turns the JSON:API response into a compact set of facts (`src/coingecko.ts`).

| Endpoint | Tool | What the verdict uses it for |
|---|---|---|
| `GET /onchain/networks/solana/tokens/{mint}` | `get_token`, and the Worker before any model call | Does CoinGecko know the token at all (404 ⇒ "unknown token", nothing is run or stored). Price at verdict (stored in the memo), FDV, market cap, total liquidity across pools, 24h volume. Liquidity vs FDV is the first rug signal. |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `get_token_security` | Mint and freeze authority (active authority ⇒ the issuer can print or freeze), honeypot flag, holder count, top-10 holder share, developer holding, launchpad graduation, GeckoTerminal trust score, socials. |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | `get_token_pools` | Every pool: DEX, **pool age**, liquidity, price change and volume per window (5m/1h/6h/24h), buys vs sells and **unique buyers vs sellers** per window, locked liquidity. Side-aware: when the token is the pool's quote token, buys and sells are inverted. |
| `GET /onchain/networks/solana/pools/{pool}/trades` | `get_pool_trades` | Latest ~300 trades: buy/sell split by count and USD, unique wallets, largest buy and sell, **share of selling from the top 3 sellers** (a few wallets dumping into the call), sells over $1k. Buy/sell is recomputed from the token flow. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=60` | `get_pool_ohlcv` | For pools under a day old: momentum right now, drawdown from the high, whether volume is concentrated in the last 15 minutes (a pump in progress). |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=48` | `get_pool_ohlcv` | For older pools: 2-day trend and drawdown. |
| `GET /onchain/networks/solana/trending_pools`, `/new_pools` | `get_market_context` | Optional baseline: median liquidity and 24h change of what's trending or new, and whether the called token is among them. |
| `GET /onchain/networks/solana/tokens/multi/{mints}` | cron, scorecard | The +1h and +24h price and liquidity snapshots of up to 30 verdicts in one call (the scores), and the "now" column. |
| `GET /onchain/networks/solana/trending_pools?duration=5m`, `/new_pools?page=10` | cron | Where the vetter finds pools 10–120 minutes old with real trading to vet on its own. |
| `GET /onchain/networks/solana/trending_pools` | cron | The trending pool it vets on its own, in CoinGecko's rank order. |
| `GET /onchain/networks/solana/new_pools` | `/api/fresh` | The "a pool launched minutes ago" demo button: picks the newest real Solana pool. |

Keys: `COINGECKO_API_KEY` (Demo, header `x-cg-demo-api-key`, base `https://api.coingecko.com/api/v3/onchain`) or `COINGECKO_PRO_API_KEY` (Pro, `x-cg-pro-api-key`, `https://pro-api.coingecko.com/api/v3/onchain`). Without a key the Worker falls back to the keyless GeckoTerminal API (`https://api.geckoterminal.com/api/v2`, same JSON) for development; the UI and every verdict record show which source was used. Responses are cached (30 s – 10 min per endpoint; in the isolate's memory, and for the read-only pages also in the Cache API) and 429s are retried with backoff, to stay inside the plan's rate limits. With a Pro key (for example the hackathon's Analyst key) set as `COINGECKO_PRO_API_KEY`, the Worker uses the Pro base URL with no other change; `/api/health` shows which source is in use.

---

## How Solana is used

1. **Pre-registration.** Once the agent has decided, and before the verdict leaves the Worker, the Worker builds the verdict record (decision, confidence, mint, price and liquidity at verdict, time, the model that answered, rationale, risks, numbers, code adjustments, the hash of the tool data), serialises it as canonical JSON (keys sorted), hashes it with SHA-256, and sends an **SPL Memo** transaction (program `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) on **devnet** from a server keypair:

   ```
   callvetter:v1 avoid c=0.72 mint=<mint> t=<unix time> p=<price usd> h=<sha256 of the record>
   ```

   The transaction is built and signed with `@solana/kit` inside the Worker (WebCrypto Ed25519) and sent over JSON-RPC; the Worker then polls for confirmation up to 8 times (about 15 seconds), stores the verdict, and only then returns it. The UI links to `https://explorer.solana.com/tx/<sig>?cluster=devnet`. Three outcomes:

   - **confirmed**: the verdict is pre-registered. Only these are listed on the scorecard and scored.
   - **sent, not yet confirmed**: the verdict is returned marked "not pre-registered yet" and is not listed. The scheduled job checks the signature again every 15 minutes (one `getSignatureStatuses` call for all pending ones); once confirmed it joins the record, and if it is still unknown after 10 minutes it is marked expired and stays off.
   - **failed** (RPC refused, no signer, transaction error): the verdict is stored and reachable by its id, marked "not pre-registered: excluded from the scorecard" with the reason. It is never listed or scored.

   So the claim is: every verdict on the scorecard was written to Solana before its outcome was known. It is not: every verdict ever produced has a memo.

2. **Verification, without trusting this site.** `verdict.html?id=…` draws the card from the stored record itself, hashes that record in your browser, reads the transaction from devnet RPC, and checks that (a) the hash matches the memo, (b) the memo text is in the transaction's logs, (c) the transaction's fee payer is the vetter's memo key, (d) the block time is within two minutes of the time in the record, (e) the stored tool data hashes to the `facts_sha256` inside the record. The same checks run from a terminal:

   ```
   node scripts/verify.mjs https://<worker-host> <verdict-id> [expected-signer-address]
   ```

   Because the hash covers the whole record, the decision, confidence and price can't be changed after the fact, and a verdict can't be back-dated. The memo signer's address is shown at `/api/health` (`memo_signer`; pass it to the script as the third argument if you noted it earlier and do not want to take it from the site). Anyone can list that address's transactions in the explorer and filter on the memo prefix `callvetter:v1` to see every verdict memo it ever sent, and so spot a verdict that was registered and later removed from the list. (The same key also signs memos with other prefixes for another Akratos project; those are not verdicts.)

3. **Scorecard.** `/scorecard.html` lists the verdicts with a confirmed memo: the price then (also in the memo), the price at **+1h** and **+24h** (snapshots the cron stored), the 24h outcome, and the price now for context. See "Track record" below for the rules.

Devnet is used so judges can run it for free; switching `SOLANA_RPC_URL` to a mainnet RPC (and funding the key) pre-registers on mainnet with no code change.

---

## Track record

### How it grows

A Cron Trigger runs the Worker every 15 minutes (`wrangler.toml` `[triggers]`, `src/index.ts` `runScheduled`):

1. **The vetter's own call, every 2 hours** (00:00, 02:00, … UTC; `AUTO_VET_EVERY_HOURS`). It picks **one** Solana token and vets it through exactly the same pipeline as a user's call: agent loop, code checks, memo on Solana before the verdict is stored (`src/autovet.ts`). The source alternates from one slot to the next:
   - **a fresh pool** (channel `auto: new pool`): a pool 10–120 minutes old with at least 50 trades and $5k volume in the last hour, the busiest first, from `trending_pools?duration=5m` and `new_pools?page=10`;
   - **a trending pool** (channel `auto: trending`): the highest-ranked pool in `trending_pools` with at least $10k liquidity.

   It never picks SOL, stablecoins, liquid-staking SOL, wrapped BTC/ETH or large caps (JUP, BONK, WIF and others; the list is `MAJOR_MINTS`), and never a token vetted before, by anyone. If the list whose turn it is has nothing that qualifies, the other fills the slot.

   **One vet per run, in code.** A Worker invocation on the free plan may make 50 subrequests. On 15 December 2026 a run that vetted two tokens used them up before the second memo could be sent, so that verdict has no memo (it is stored, and not on the scorecard). Now one invocation vets at most one token whatever `AUTO_VETS_PER_RUN` says, and every outbound call of a vet goes through one counter (`src/budget.ts`): of 44 counted calls, 12 are reserved for the memo (blockhash, send, up to 8 status polls), so the model calls (at most 8 turns, one retry each), the CoinGecko calls (at most 8, plus 3 list calls and the token check) can never take them.
2. **Snapshots, every run, after the vet.** Each verdict's token is priced once at **+1 hour** and once at **+24 hours** with CoinGecko `/tokens/multi` (30 tokens per call) and the price and liquidity are stored next to the verdict (`src/snapshots.ts`). A stored snapshot is never changed. If the job could not take it on time (+1h within 30 minutes, +24h within 2 hours, e.g. CoinGecko was down) it is stored as **missed** and never filled in with a later price. A token that is absent from CoinGecko's answer is read once more on the next run and stored as **not found** only if it is absent again; a 404 or a malformed answer for the whole request is a failed read and is retried.
3. **Memo re-check, every run.** Memos that were sent but not confirmed when their verdict was stored are checked again (see "How Solana is used").
4. **Cost cap.** At most `AUTO_VETS_PER_DAY` (12) auto vets per UTC day, so model cost stays around $1 a day; `AUTO_VETS_PER_DAY=0` turns them off. CoinGecko use by the cron: 3 list calls, 1 token check and 4–8 data calls per vet run (12 runs a day, so about 100 to 150 calls), plus one `/tokens/multi` call per 30 tokens in any 15-minute run that has a snapshot due.

Auto verdicts carry `source: "auto"` and their channel **inside the hashed record**, so they can't be relabelled later; user verdicts carry `source: "user"`. The scorecard keeps them apart: `/scorecard.html` (the default, `?source=auto`) is the vetter's own picks and its summary; `?source=user` is visitors' calls with their own summary. There is no combined view, so nobody can pad the headline numbers by submitting calls.

### Scoring rules

The agent gives one of four answers. Scores use the **+24h snapshot** only (`src/scorecard.ts`); until it exists a verdict is **pending**. A token has **dropped** if, at +24h, its price is 30 % or more below the price the agent saw, or its liquidity has fallen from $1k or more at the verdict to under $1k, or CoinGecko no longer lists it (two reads).

- **avoid** is **right** if the token dropped, **wrong** if it did not.
- **pass** is **right** if the token did not drop, **wrong** if it did.
- **watch** and **abstain** are **not scored**. They still count in the **base rate**: of the counted verdicts with a 24h outcome, any decision, the share whose token dropped. Most new Solana tokens fall, so an avoid hit rate only means something next to the base rate; a pass hit rate only means something if it is well above 1 − base rate.
- **Not counted** at all, in the scores or the base rate:
  - a token that was **already under $1k liquidity when the verdict was made**: nothing could change after the verdict, so an "avoid" on a dead token earns nothing;
  - any **later verdict on a token that already has a listed one** (per tab): one scored verdict per token, the earliest;
  - a verdict **without a confirmed memo** (it is not listed either).
- For verdicts made before liquidity was stored in the record (the first ones, on 15 December 2026), low liquidity at +24h alone is not a drop; the price rule still applies.
- A verdict without a price at verdict time is **no price** (unless the token is gone, which is a drop); a **missed** snapshot is not scored.

The summary shows, at 24h: verdicts by decision, the **avoid hit rate** (scored avoids whose token dropped), the **pass hit rate** (scored passes whose token did not drop), the base rate, how many abstained, average confidence when right vs wrong, how many are pending, how many were not counted and why, and how many verdicts of that tab are not listed for lack of a confirmed memo; the same at +1h as a secondary line. **No percentage is given from fewer than 5 verdicts** (the API returns `null`, the page shows the counts). "Now" (re-priced on page load) is context, never scored.

---

## Run it

Requirements: Node 20.18+, a Cloudflare account (free plan is fine), an Anthropic API key, a CoinGecko Demo key (free) and the Solana CLI or a browser for the devnet faucet.

```bash
git clone <this repo> call-vetter && cd call-vetter
npm install
npm test                      # 98 offline tests, recorded CoinGecko fixtures, scripted model, SQLite (sql.js)

# 1. Database
npx wrangler login
npx wrangler d1 create call-vetter          # paste the printed database_id into wrangler.toml
npx wrangler d1 migrations apply call-vetter --remote   # 0001 schema, 0002 track record; apply before deploying new code

# 2. Memo keypair (devnet)
npm run keygen                               # writes call-vetter-keypair.json (git-ignored), prints the address
solana airdrop 1 <address> --url devnet      # or paste the address at https://faucet.solana.com

# 3. Secrets (never in files)
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put COINGECKO_API_KEY             # or COINGECKO_PRO_API_KEY
npx wrangler secret put VETTER_SOLANA_SECRET_KEY < call-vetter-keypair.json
npx wrangler secret put SOLANA_RPC_URL                # required: a provider's devnet RPC URL; the public api.devnet.solana.com refuses Workers
npx wrangler secret put VET_API_TOKEN                 # optional, see "API"

# 4. Deploy
npx wrangler deploy
curl https://call-vetter.<you>.workers.dev/api/health
```

`wrangler deploy` also registers the cron (every 15 minutes). Its runs show in the Worker's logs as `{"cron": {...}}` lines (the token vetted, snapshots taken, memos re-checked, subrequests used, errors). To try it locally: `npx wrangler dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"`.

Local: copy the settings you need from `.env.example` into `.dev.vars`, then `npx wrangler d1 migrations apply call-vetter --local && npx wrangler dev`.

Every setting, its default and what it does is in [`.env.example`](.env.example). Non-secret defaults are in `wrangler.toml` `[vars]`: model `claude-sonnet-5-5`, effort `medium`, 10 vets per IP per hour, 60 user vets per UTC day in total, 10-minute dedupe per mint, 1 auto vet per run every 2 hours, at most 12 a day. The RPC URL is a secret (it carries the provider's key), not a var.

### The model

The agent runs on the Anthropic Messages API with tool use (`@anthropic-ai/sdk`), model `claude-sonnet-5-5` by default (`ANTHROPIC_MODEL`), adaptive thinking at effort `medium` (`ANTHROPIC_EFFORT`). Tool definitions use `strict: true`, `tool_choice` is `auto`, the system prompt is cached, and thinking blocks are passed back unchanged between turns. Server-side refusal fallback is on (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`); set `ANTHROPIC_FALLBACKS=off` to send plain requests. The loop is capped at 8 model turns and 8 data calls, and the SDK retries a failed request once; if no valid verdict arrives, the result is abstain. The record stores the model name the API reported for the answer, which differs from `ANTHROPIC_MODEL` if a fallback answered.

---

## API (for the Akratos bot and other agents)

| Method | Path | |
|---|---|---|
| `POST` | `/api/vet` | Body `{"mint": "...", "channel": "optional", "called_at": "optional ISO time"}`. Returns the verdict JSON. With `?stream=1` or `Accept: application/x-ndjson`, streams events (`start`, `tool_call`, `tool_result`, `registering`, then `thinking` (the agent's notes), `verdict` and `registered`, or `error`). `404` with `"unknown_token": true` when CoinGecko has no record of the mint (nothing is run or stored); `429` over a limit. |
| `GET` | `/api/verdicts?limit=50&source=auto` | Track record of one source, `auto` (the default) or `user`: only verdicts with a confirmed memo, with `h1` and `h24` snapshots and outcomes (`score` is the 24h one), `now`, the summary, and `not_listed` (verdicts of that source without a confirmed memo). `channel` is the list an auto pick came from, `null` for user verdicts. |
| `GET` | `/api/verdicts/{id}` | One verdict, pre-registered or not, with `record_json` (exactly what was hashed), `hash`, `memo`, `signature`, `registration` (`confirmed`, `unconfirmed` or `none`), `pre_registered`, `memo_error`, and the data steps with the tool outputs (`steps[].facts`). |
| `GET` | `/api/fresh` | The newest Solana pool's token from CoinGecko `new_pools`. |
| `GET` | `/api/health` | Model, data source, memo signer address, cluster, the limits in force. No secrets. |
| `POST` | `/mcp` | MCP server (Streamable HTTP, JSON responses): tools `vet_call`, `get_verdict`, `list_verdicts`. A JSON-RPC batch may hold at most 20 messages and at most one `vet_call`, and runs in order. |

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
  "signature": "…", "explorer_url": "https://explorer.solana.com/tx/…?cluster=devnet", "memo_error": null,
  "registration": "confirmed", "pre_registered": true
}
```

Check `pre_registered` before relying on a verdict's place in the record: it is `true` only when the memo is confirmed.

Limits on starting a vet (each is a paid model run):

- A mint vetted in the last `VET_DEDUPE_MINUTES` (10) returns the stored verdict with `"reused": true`.
- `VET_RATE_LIMIT_PER_HOUR` (10) vets per IP address per clock hour, and `USER_VETS_PER_DAY` (60) user vets per UTC day for all addresses together. Both counters are a single atomic SQL statement, so parallel requests cannot slip past them. A request counts against the hourly limit even if it is then refused.
- The mint must exist on CoinGecko: one cached call is made before any model call, and an unknown mint gets `404` "unknown token".
- The `channel` text is given to the model as untrusted context and is not stored or shown anywhere.
- Browsers: only this site's own pages may start a vet. `POST /api/vet` with an `Origin` header from another site gets `403`, and an MCP `vet_call` from such a page returns a tool error, unless that origin is listed in `ALLOWED_ORIGINS`. The rest of `/mcp` (listing tools, `get_verdict`, `list_verdicts`) is open to any origin, so a browser-based MCP client can connect and read. Requests without an `Origin` header (curl, a bot, server-side MCP clients) are not affected. The read-only `GET` endpoints are open to any origin.
- Callers with `Authorization: Bearer <VET_API_TOKEN>` skip the per-IP limit and the daily cap.

Akratos integration (planned, not in this repo): when a picked caller posts a mint, the bot calls `/api/vet` in parallel with nothing on the auto-buy path, and shows the verdict on the trade card; users can then choose to skip `avoid` calls. MCP clients (Claude, ChatGPT and others) can add `https://<host>/mcp` as a connector.

---

## Project layout

```
src/index.ts        Worker routes, vet flow (token check → agent → hash → memo → D1), scorecard, limits, dedupe, cron
src/budget.ts       Subrequest budget of one invocation, with the memo's reserved share
src/agent.ts        Agent loop and system prompt (Claude client injected)
src/tools.ts        Tool definitions, tool runner, live-step headlines
src/coingecko.ts    CoinGecko client (Demo / Pro / keyless), cache, response → facts
src/verdict.ts      Verdict schema (strict tool), parsing, number checks (cited and in text), pass guards
src/memo.ts         Canonical JSON, SHA-256, memo format
src/solana.ts       Memo transaction (@solana/kit), JSON-RPC send + confirm, later re-check
src/scorecard.ts    Outcome rules (24h horizon) and summary
src/snapshots.ts    +1h / +24h price snapshots (cron)
src/autovet.ts      The vetter's own pick from new_pools / trending_pools, one per run, daily cap
src/mcp.ts          Minimal MCP server
public/             index.html (vet), scorecard.html, verdict.html (verify), style.css, app.js, common.js
migrations/         D1 schema (0001 verdicts, 0002 source, channel, snapshots)
scripts/            keygen.mjs, verify.mjs
test/               vitest suites + CoinGecko fixtures recorded with curl (test/fixtures)
```

## Tests

`npm test` runs offline (98 tests): CoinGecko responses recorded with curl on 2026-12-15 (BONK, a pump.fun token minutes after launch, trending and new pools, a 404), a scripted stand-in for the Claude API, and a fake Solana RPC. The D1 queries run on SQLite (sql.js) with the real migrations applied. They cover:

- the fact extraction and the agent loop (tool order, results returned in one message, retry on an invalid verdict, abstain on no verdict, bad tool arguments, the turn and data-call caps);
- the number checks (1 % relative with no absolute floor, invented micro-cap prices rejected on the recorded fixtures, the source tool, figures in free text, the confidence cut) and the pass guards (no pass without the token and security data);
- the memo hash, the signed transaction's layout, bounded polling, a polling error that keeps the signature, the later re-check;
- the Worker flow end to end: the memo hash equals the stored record's hash, the verdict event and the agent's notes come after the memo step, a failed or unconfirmed memo keeps the verdict off the list, the tool data hash, no stored channel text, the model name;
- the limits: 40 parallel vets from one address (exactly 10 reach the model), 40 from different addresses against the daily cap, an unknown token (no model call, nothing stored), an MCP batch of 40 `vet_call`s (refused), foreign browser origins (no vet from another site's page, MCP reads allowed);
- the auto vet: selection (pool lists recorded from GeckoTerminal at 05:29 UTC on 2026-12-15: age and activity filters, majors and already-vetted tokens skipped), one vet per run whatever the setting, alternation, the subrequest budget with the memo's reserve (a run that takes all 8 turns and 8 data calls still confirms its memo), 14 days of slots with no slot skipped by the daily cap;
- snapshots (due, missed, a first miss confirmed or reversed by the second read, a 404 treated as a failed read, write-once, batches of 30) and the scoring and summary (the two tabs, one scored verdict per token, tokens already under $1k, no rate under 5).

## Limitations

- **Tried end to end on 2026-12-15** with live Claude (claude-sonnet-5-5), a CoinGecko Demo key and devnet memos. The first run (BONK → pass 0.55 in about 10 s) produced a verdict but no memo: the public devnet RPC (api.devnet.solana.com) refuses Cloudflare Workers, so `SOLANA_RPC_URL` must point at an RPC provider's devnet endpoint. With that set, a pump.fun token 30 s after its pool opened → abstain, memo confirmed one second later, and the in-browser verification passes. At 08:00 UTC the first scheduled run vetted two tokens and the second memo failed on the subrequest limit; that is what the one-vet-per-run rule and the memo's reserved budget fix. Those two verdicts without a memo are stored, reachable by id, and not on the scorecard. The fixes in this version (limits, number checks, scorecard rules) are covered by the offline tests; they have not yet been observed over a full 24-hour cycle in production.
- The auto picks are not a random sample: they lean to pools that are busy right now, which is what call channels post, but it means the hit rates describe that kind of token. The base rate is shown so the hit rates can be read against it.
- "pass is right if the token did not fall 30 % in 24 hours" is a low bar for a single call; it measures whether pass avoided the blow-ups, not whether it found winners. The +1h and now columns show the rest.
- Snapshots are taken by a 15-minute cron, so "+1h" is a price read between 1h and 1h30m after the verdict and "+24h" between 24h and 26h (the exact time is stored). CoinGecko prices lag the chain by seconds to minutes.
- The number check proves a figure is one the tools returned, not that it is used in the right sense. Derived figures the model works out itself (a ratio, a sum) are flagged as "not found in the data" even when the arithmetic is right; the model is told not to write them.
- The daily cap on user vets and the per-IP limit count requests that were admitted, including ones that then failed, so a burst of failing requests can use up the day's allowance for visitors. The vetter's own picks are not affected.
- CoinGecko's onchain data lags the chain by seconds to minutes; a call vetted in its first minute may see no pool yet (the agent abstains).
- Holder data is missing for many fresh tokens; the agent is told to treat missing data as missing, not as safe.
- The memo proves when a verdict was made and that it wasn't changed; it can't prove a verdict was never made and withheld, except that the signer's full memo history is public. A verdict whose memo failed has no onchain trace at all: such verdicts are kept in the database and counted (`not_listed` in the API, a line on the scorecard), but that count is the site's own statement.
- Free Workers plan: 10 ms CPU per request (and per cron run) is tight for signing plus JSON work, and 50 subrequests per invocation is why a run vets one token; the paid plan (or a lighter model effort) is safer under load. A cron run cut short leaves its snapshots for the next run (they are missed only after the window); an auto vet cut short is not stored, and if that happens between its memo and the database write, the memo is on Solana with no verdict behind it (visible in the signer's history). If the subrequest budget runs out during the agent's work, that vet fails without a verdict rather than producing one without a memo.
- Rate limits: one vet costs 5–9 CoinGecko calls; the plan's limits bound throughput. With 60 user vets and 12 auto vets a day at most, that is under 700 calls a day, plus the snapshots and page loads. The cache and dedupe help.

## Provenance

Built from 1 December 2026 for the Long Tail hackathon. New code, separate from the Akratos Telegram bot (it shares only the idea and the name); nothing here is copied from the bot's repository.

## Attribution

Market data provided by [CoinGecko](https://www.coingecko.com) via the CoinGecko onchain DEX API (GeckoTerminal). Shown on every page that displays data. Solana memos use the SPL Memo program.

## License

MIT

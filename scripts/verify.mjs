// Verify a stored verdict against its Solana memo, without trusting the web page.
//   node scripts/verify.mjs https://<your-worker-host> <verdict-id> [expected-signer-address]
// Checks: the record's SHA-256, that the memo commits to it, that the stored tool data hashes to
// the value inside the record, that the memo text is in the transaction, who signed it, and when.
import { createHash } from "node:crypto";

const [host, id, expectedSigner] = process.argv.slice(2);
if (!host || !id) {
  console.error("usage: node scripts/verify.mjs <base-url> <verdict-id> [expected-signer-address]");
  process.exit(2);
}
const base = host.replace(/\/$/, "");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const canonicalJson = (x) =>
  x === null || typeof x !== "object"
    ? JSON.stringify(x)
    : Array.isArray(x)
      ? `[${x.map(canonicalJson).join(",")}]`
      : `{${Object.keys(x).filter((k) => x[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k])}`).join(",")}}`;

const r = await fetch(`${base}/api/verdicts/${id}`).then((x) => x.json());
if (r.error) throw new Error(r.error);
const record = JSON.parse(r.record_json); // what was hashed, not the server's parsed copy
let failed = false;
const say = (label, ok, text) => {
  if (ok === false) failed = true;
  console.log(`${label.padEnd(16)} ${text}  ${ok === null ? "" : ok ? "ok" : "MISMATCH"}`);
};
const hash = sha(r.record_json);
const memoHash = /h=([0-9a-f]{64})/.exec(r.memo)?.[1];
say("record hash", hash === r.hash, hash);
say("memo hash", memoHash === hash, String(memoHash));
if (record.facts_sha256) {
  const fh = sha(canonicalJson((r.steps || []).map((s) => ({ tool: s.tool, input: s.input, ok: s.ok, facts: s.facts }))));
  say("tool data hash", fh === record.facts_sha256, fh);
} else say("tool data hash", null, "not in this record (made before tool data was stored)");
if (!r.signature) {
  console.log(`not pre-registered: excluded from the scorecard. Reason: ${r.memo_error || "no memo transaction was sent"}`);
  process.exit(1);
}
const rpc = r.explorer_url.includes("cluster=devnet") ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com";
const tx = await fetch(rpc, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [r.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }] }),
}).then((x) => x.json());
const t = tx.result;
if (!t) {
  console.log("memo transaction not found on the cluster: not pre-registered (yet)");
  process.exit(1);
}
const logs = (t.meta?.logMessages || []).join("\n");
say("onchain memo", !t.meta?.err && logs.includes(r.memo), "memo text in the transaction logs");
const payer = t.transaction?.message?.accountKeys?.[0];
const published = expectedSigner || (await fetch(`${base}/api/health`).then((x) => x.json()).then((x) => x.memo_signer).catch(() => null));
say("signer", published ? payer === published : null, `${payer}${published ? ` (expected ${published}${expectedSigner ? "" : ", from /api/health"})` : ""}`);
const bt = t.blockTime * 1000;
const made = Date.parse(record.created_at);
say("block time", bt >= made - 5000 && bt - made < 120000, `${new Date(bt).toISOString()} (verdict made ${record.created_at})`);
console.log(`explorer         ${r.explorer_url}`);
process.exit(failed ? 1 : 0);

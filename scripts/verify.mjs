// Verify a stored verdict against its Solana memo, without trusting the web page.
//   node scripts/verify.mjs https://<your-worker-host> <verdict-id>
import { createHash } from "node:crypto";

const [host, id] = process.argv.slice(2);
if (!host || !id) {
  console.error("usage: node scripts/verify.mjs <base-url> <verdict-id>");
  process.exit(2);
}
const r = await fetch(`${host.replace(/\/$/, "")}/api/verdicts/${id}`).then((x) => x.json());
if (r.error) throw new Error(r.error);
const hash = createHash("sha256").update(r.record_json).digest("hex");
const memoHash = /h=([0-9a-f]{64})/.exec(r.memo)?.[1];
console.log(`record hash      ${hash}  ${hash === r.hash ? "ok" : "MISMATCH"}`);
console.log(`memo hash        ${memoHash}  ${memoHash === hash ? "ok" : "MISMATCH"}`);
if (!r.signature) {
  console.log("no memo transaction was sent for this verdict");
  process.exit(1);
}
const rpc = r.explorer_url.includes("cluster=devnet") ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com";
const tx = await fetch(rpc, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [r.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }] }),
}).then((x) => x.json());
const logs = (tx.result?.meta?.logMessages || []).join("\n");
console.log(`onchain memo     ${logs.includes(r.memo) ? "ok, matches" : "NOT FOUND"}`);
console.log(`block time       ${tx.result ? new Date(tx.result.blockTime * 1000).toISOString() : "n/a"}  (verdict made ${r.verdict.created_at})`);
console.log(`explorer         ${r.explorer_url}`);

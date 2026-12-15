import { $, esc, verdictCard, chainBlock } from "/common.js";

const steps = $("#steps");
const items = new Map();

function addStep(id, cls, tool, endpoint, headline, ms) {
  let li = items.get(id);
  if (!li) {
    li = document.createElement("li");
    steps.appendChild(li);
    items.set(id, li);
  }
  li.className = cls;
  li.innerHTML = `<span class="dot"></span><div><div class="tool">${esc(tool)}</div>${endpoint ? `<div class="ep">GET ${esc(endpoint)}</div>` : ""}${headline ? `<div class="hl">${esc(headline)}</div>` : ""}</div><span class="ms">${ms !== undefined ? ms + " ms" : ""}</span>`;
}

let n = 0;
function onEvent(e) {
  if (e.type === "start") addStep("start", "note", "agent", "", `model ${e.model} · data ${e.data_source}`);
  else if (e.type === "thinking") addStep("t" + n++, "note", "agent", "", e.text);
  else if (e.type === "tool_call") addStep(e.id, "run", e.tool, "", Object.keys(e.input || {}).length ? JSON.stringify(e.input) : "");
  else if (e.type === "tool_result") addStep(e.id, e.ok ? "ok" : "err", e.tool, "/onchain" + e.endpoint, e.headline, e.ms);
  else if (e.type === "registering") addStep("reg", "run", "solana memo", "", "the agent has decided; writing the verdict's hash to Solana devnet before showing it…");
  // The server sends the agent's notes and the verdict only after the memo attempt has finished.
  else if (e.type === "verdict") addStep("v", "ok", "submit_verdict", "", `${e.verdict.decision} @ ${e.verdict.confidence.toFixed(2)}${e.verdict.adjustments.length ? " (adjusted by code checks)" : ""}`);
  else if (e.type === "registered") {
    if (items.has("reg"))
      addStep("reg", e.registration === "confirmed" ? "ok" : "err", "solana memo", "", e.registration === "confirmed" ? `confirmed: tx ${e.signature.slice(0, 16)}…` : e.registration === "unconfirmed" ? `sent, not confirmed yet: tx ${e.signature.slice(0, 16)}…` : `no memo: ${e.memo_error}`);
    if (e.reused) addStep("reuse", "note", "cache", "", "This mint was vetted minutes ago; showing that stored verdict.");
    const v = { ...e.verdict };
    const card = $("#verdict");
    card.className = `card verdict ${v.decision}`;
    card.innerHTML = verdictCard(v, { unverified: v.unverified_numbers, model_decision: v.model_decision, model_confidence: v.model_confidence }) + chainBlock(e);
    card.classList.remove("hidden");
  } else if (e.type === "error") $("#error").textContent = e.error;
}

async function run(mint, channel) {
  $("#go").disabled = true;
  $("#error").textContent = "";
  $("#verdict").classList.add("hidden");
  steps.innerHTML = "";
  items.clear();
  $("#stepsCard").classList.remove("hidden");
  try {
    const res = await fetch("/api/vet?stream=1", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ mint, channel: channel || undefined }),
    });
    if (!res.ok || !res.body) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
  } catch (err) {
    $("#error").textContent = err.message;
  } finally {
    $("#go").disabled = false;
  }
}

$("#f").addEventListener("submit", (e) => {
  e.preventDefault();
  const mint = $("#mint").value.trim();
  history.replaceState(null, "", `?mint=${encodeURIComponent(mint)}`);
  run(mint, $("#channel").value.trim());
});
document.querySelectorAll("[data-mint]").forEach((a) =>
  a.addEventListener("click", (e) => {
    e.preventDefault();
    $("#mint").value = a.dataset.mint;
  }),
);
$("#fresh").addEventListener("click", async (e) => {
  e.preventDefault();
  // The newest Solana pool from CoinGecko's new_pools list: a realistic fresh "call".
  try {
    const j = await fetch("/api/fresh").then((r) => r.json());
    if (j.mint) $("#mint").value = j.mint;
  } catch {
    $("#error").textContent = "Could not load new pools.";
  }
});
const q = new URLSearchParams(location.search).get("mint");
if (q) $("#mint").value = q;

// Shared rendering helpers. No framework, no build step.
export const $ = (s, el = document) => el.querySelector(s);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const short = (a) => (a && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");
export const fmtNum = (x) => {
  if (x === null || x === undefined || !Number.isFinite(Number(x))) return "n/a";
  const n = Number(x), a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (n / 1e3).toFixed(1) + "k";
  if (a !== 0 && a < 0.01) return n.toPrecision(3);
  return String(Math.round(n * 100) / 100);
};
export const fmtPrice = (x) => (x === null || x === undefined ? "n/a" : "$" + Number(x).toPrecision(4));
export const ago = (iso) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return `${Math.round(s)}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export function verdictCard(v, extra = {}) {
  const d = v.decision;
  const list = (xs) => (xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<p class="muted">none</p>`);
  const nums = (v.numbers_used || [])
    .map((n) => {
      const bad = (extra.unverified || []).some((u) => u.label === n.label && u.value === n.value);
      return `<tr><td>${esc(n.label)}</td><td class="num">${esc(fmtNum(n.value))}</td><td class="mono muted">${esc(n.source)}</td><td>${bad ? '<span class="bad">not in data</span>' : '<span class="ok">matched</span>'}</td></tr>`;
    })
    .join("");
  const adj = (v.adjustments || []).length
    ? `<div class="adj"><b>Code checks changed the model's verdict${extra.model_decision ? ` (model said ${esc(extra.model_decision)} @ ${Number(extra.model_confidence).toFixed(2)})` : ""}:</b><ul>${v.adjustments.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></div>`
    : "";
  return `
  <div class="vhead">
    <span class="badge ${esc(d)}">${esc(d)}</span>
    <span class="conf">confidence ${Number(v.confidence).toFixed(2)}</span>
    <span class="confbar"><i style="width:${Math.round(Number(v.confidence) * 100)}%"></i></span>
    <span class="muted">${esc(v.symbol || "")} <span class="mono">${esc(short(v.mint))}</span> · price at verdict ${fmtPrice(v.price_usd)}</span>
  </div>
  <p class="rationale">${esc(v.rationale)}</p>
  <div class="cols">
    <div><h4>Key risks</h4>${list(v.key_risks)}</div>
    <div><h4>Key positives</h4>${list(v.key_positives)}</div>
  </div>
  ${nums ? `<h4 style="margin-top:14px" class="muted">Numbers it relied on (each checked against the CoinGecko data)</h4><table><tr><th>What</th><th class="num">Value</th><th>Tool</th><th>Check</th></tr>${nums}</table>` : ""}
  ${adj}`;
}

/** Same serialisation as the Worker (src/memo.ts): object keys sorted at every level. */
export function canonicalJson(x) {
  if (x === null || typeof x !== "object") return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(x).filter((k) => x[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k])}`).join(",")}}`;
}
export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** confirmed: memo on Solana. unconfirmed: sent, not seen confirmed yet. none: no memo. Older API answers have no `registration`. */
export const registrationOf = (r) => r.registration || (!r.signature ? "none" : !r.memo_error ? "confirmed" : /^sent, not yet confirmed/.test(r.memo_error) ? "unconfirmed" : "none");

export function chainBlock(r) {
  const reg = registrationOf(r);
  const tx = r.signature && r.explorer_url ? ` · <a href="${esc(r.explorer_url)}" target="_blank" rel="noopener">view memo transaction</a>` : "";
  if (reg === "confirmed")
    return `<div class="chain">Pre-registered on Solana <span class="ok">✓</span>${tx} ·
      <a href="/verdict.html?id=${esc(r.id)}">verify hash</a>
      <div class="mono muted" style="margin-top:6px">${esc(r.memo)}</div></div>`;
  if (reg === "unconfirmed")
    return `<div class="chain"><span class="warn">Not pre-registered yet: excluded from the scorecard until the memo is confirmed.</span> The memo transaction was sent but was not confirmed when the verdict was stored; the scheduled job checks it again within 15 minutes${tx} · <a href="/verdict.html?id=${esc(r.id)}">details</a></div>`;
  return `<div class="chain"><span class="warn">Not pre-registered: excluded from the scorecard.</span> Reason: ${esc(r.memo_error || "no memo transaction")}${tx} · <a href="/verdict.html?id=${esc(r.id)}">details</a></div>`;
}

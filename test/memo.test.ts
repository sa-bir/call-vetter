import { describe, expect, it } from "vitest";
import { getBase58Decoder, getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder } from "@solana/kit";
import { canonicalJson, memoText, parseMemo, recordHash, sha256Hex, type VerdictRecord } from "../src/memo.js";
import { buildMemoTx, clusterOf, explorerUrl, MEMO_PROGRAM, parseSecretKey, sendMemo, signatureStates, signerFromSecret } from "../src/solana.js";

// A throwaway key generated for tests only (never funded, never used on any cluster).
async function testSecret(): Promise<{ json: string; b58: string }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pk8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const bytes = new Uint8Array([...pk8.slice(-32), ...pub]);
  return { json: JSON.stringify([...bytes]), b58: getBase58Decoder().decode(bytes) };
}

const rec: VerdictRecord = {
  v: 1,
  id: "00000000-0000-4000-8000-000000000000",
  mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  symbol: "Bonk",
  decision: "watch",
  confidence: 0.62,
  price_usd: 0.000001775855376,
  created_at: "2026-12-15T05:00:00.000Z",
  model: "claude-sonnet-5-5",
  data_source: "coingecko-demo",
  rationale: "r",
  key_risks: [],
  key_positives: [],
  numbers_used: [{ label: "liq", value: 1, source: "get_token" }],
  adjustments: [],
  unverified_numbers: [],
  model_decision: "watch",
  model_confidence: 0.62,
  channel: null,
};

describe("memo", () => {
  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  it("hash is stable and the memo round-trips", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const h = await recordHash(rec);
    expect(h).toBe(await recordHash({ ...rec }));
    expect(h).not.toBe(await recordHash({ ...rec, confidence: 0.63 }));
    const m = memoText(rec, h);
    expect(m.length).toBeLessThan(400);
    expect(parseMemo(m)).toEqual({ decision: "watch", confidence: 0.62, mint: rec.mint, t: Date.parse(rec.created_at) / 1000, price: 0.00000177586, hash: h });
  });
});

describe("solana memo transaction", () => {
  it("parses keys in both formats", async () => {
    const k = await testSecret();
    expect((await signerFromSecret(k.json)).address).toBe((await signerFromSecret(k.b58)).address);
    expect(() => parseSecretKey("[1,2,3]")).toThrow(/64 bytes/);
  });
  it("builds a signed v0 tx with one memo instruction", async () => {
    const k = await testSecret();
    const signer = await signerFromSecret(k.json);
    const { signature, wire } = await buildMemoTx(signer, "callvetter:v1 test", "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", 100n);
    expect(signature.length).toBeGreaterThan(80);
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as any;
    expect(msg.staticAccounts).toContain(MEMO_PROGRAM);
    expect(msg.staticAccounts[0]).toBe(signer.address);
    // Fee payer must be a writable signer; the memo program read-only.
    expect(msg.header).toEqual({ numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 });
    expect(new TextDecoder().decode(msg.instructions[0].data)).toBe("callvetter:v1 test");
  });
  it("sends over JSON-RPC and waits for confirmation", async () => {
    const k = await testSecret();
    const methods: string[] = [];
    let polls = 0;
    const f = async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      methods.push(body.method);
      const r =
        body.method === "getLatestBlockhash"
          ? { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 10 } }
          : body.method === "sendTransaction"
            ? "sig"
            : { value: [++polls < 2 ? null : { confirmationStatus: "confirmed", err: null }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }));
    };
    const r = await sendMemo({ secretKey: k.b58, memo: "m", fetchFn: f, sleep: async () => {} });
    expect(r.confirmed).toBe(true);
    expect(r.explorer_url).toBe(`https://explorer.solana.com/tx/${r.signature}?cluster=devnet`);
    expect(methods).toEqual(["getLatestBlockhash", "sendTransaction", "getSignatureStatuses", "getSignatureStatuses"]);
  });
  it("an RPC error while polling never discards a sent signature", async () => {
    const k = await testSecret();
    const methods: string[] = [];
    const f = async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      methods.push(body.method);
      if (body.method === "getSignatureStatuses") return new Response("busy", { status: 503 });
      const r = body.method === "getLatestBlockhash" ? { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 10 } } : "sig";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }));
    };
    const r = await sendMemo({ secretKey: k.b58, memo: "m", fetchFn: f, sleep: async () => {} });
    expect(r.signature.length).toBeGreaterThan(80);
    expect(r.confirmed).toBe(false);
    // Bounded: 2 calls to send, then exactly 8 polls (the memo's share of the subrequest budget).
    expect(methods.filter((m) => m === "getSignatureStatuses")).toHaveLength(8);
    expect(methods).toHaveLength(10);
  });
  it("a transaction the cluster reports as failed is an error; a failed send has no signature to keep", async () => {
    const k = await testSecret();
    const mk = (statusResult: unknown, sendOk = true) => async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      if (body.method === "sendTransaction" && !sendOk) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "blockhash not found" } }));
      const r = body.method === "getLatestBlockhash" ? { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 10 } } : body.method === "sendTransaction" ? "sig" : statusResult;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }));
    };
    await expect(sendMemo({ secretKey: k.b58, memo: "m", fetchFn: mk({ value: [{ err: { InstructionError: [0, "x"] } }] }), sleep: async () => {} })).rejects.toThrow(/memo transaction failed/);
    await expect(sendMemo({ secretKey: k.b58, memo: "m", fetchFn: mk(null, false), sleep: async () => {} })).rejects.toThrow(/blockhash not found/);
  });
  it("signatureStates: one call, history searched, confirmed / failed / unknown", async () => {
    let params: any;
    const f = async (_u: string, init?: RequestInit) => {
      params = JSON.parse(String(init!.body)).params;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: [{ confirmationStatus: "finalized", err: null }, null, { confirmationStatus: "confirmed", err: { x: 1 } }, { confirmationStatus: "processed", err: null }] } }));
    };
    expect(await signatureStates("https://rpc", ["a", "b", "c", "d"], f)).toEqual({ a: "confirmed", b: "unknown", c: "failed", d: "unknown" });
    expect(params).toEqual([["a", "b", "c", "d"], { searchTransactionHistory: true }]);
    expect(await signatureStates("https://rpc", [], f)).toEqual({});
  });
  it("cluster detection", () => {
    expect(clusterOf("https://api.mainnet-beta.solana.com")).toBe("mainnet-beta");
    expect(explorerUrl("S", "https://api.mainnet-beta.solana.com")).toBe("https://explorer.solana.com/tx/S");
  });
});

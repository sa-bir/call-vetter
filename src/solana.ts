// Pre-registration: send the verdict memo as an SPL Memo transaction on Solana devnet.
// @solana/kit builds and signs the transaction (WebCrypto Ed25519, runs in Workers);
// JSON-RPC goes over an injectable fetch so tests run offline.

import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Blockhash,
  type KeyPairSigner,
} from "@solana/kit";
import type { FetchLike } from "./coingecko.js";

export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const DEFAULT_RPC = "https://api.devnet.solana.com";

/** Secret key as base58 (Phantom export) or a JSON array of 64 bytes (solana-keygen file). */
export function parseSecretKey(s: string): Uint8Array {
  const t = s.trim();
  let bytes: Uint8Array;
  if (t.startsWith("[")) {
    const arr = JSON.parse(t);
    if (!Array.isArray(arr)) throw new Error("secret key JSON must be an array");
    bytes = Uint8Array.from(arr);
  } else {
    bytes = Uint8Array.from(getBase58Encoder().encode(t));
  }
  if (bytes.length !== 64) throw new Error(`secret key must be 64 bytes, got ${bytes.length}`);
  return bytes;
}

export async function signerFromSecret(s: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(parseSecretKey(s));
}

export async function buildMemoTx(signer: KeyPairSigner, memo: string, blockhash: string, lastValidBlockHeight: bigint) {
  const ix = {
    programAddress: address(MEMO_PROGRAM),
    accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER, signer }],
    data: new TextEncoder().encode(memo),
  };
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as Blockhash, lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstruction(ix as any, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  return { signature: getSignatureFromTransaction(tx) as string, wire: getBase64EncodedWireTransaction(tx) as string };
}

async function rpc(fetchFn: FetchLike, url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`Solana RPC ${method} HTTP ${res.status}`);
  const j: any = await res.json();
  if (j.error) throw new Error(`Solana RPC ${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
  return j.result;
}

export interface MemoReceipt {
  signature: string;
  signer: string;
  cluster: string;
  explorer_url: string;
  confirmed: boolean;
}

export function explorerUrl(sig: string, rpcUrl: string): string {
  const cluster = clusterOf(rpcUrl);
  return `https://explorer.solana.com/tx/${sig}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;
}

export function clusterOf(rpcUrl: string): string {
  if (/devnet/.test(rpcUrl)) return "devnet";
  if (/testnet/.test(rpcUrl)) return "testnet";
  if (/mainnet/.test(rpcUrl)) return "mainnet-beta";
  return "devnet";
}

/** memo_error of a verdict whose memo was sent but not seen confirmed yet. The cron re-checks these. */
export const MEMO_PENDING = "sent, not yet confirmed";

/**
 * Send the memo and wait (briefly) for confirmation: at most `maxPolls` status polls.
 * Once the transaction is sent its signature is never thrown away: an RPC error while polling
 * returns `confirmed: false`, and the cron re-checks the signature later (recheckSignatures).
 * Only a status that says the transaction itself failed throws.
 */
export async function sendMemo(opts: {
  secretKey: string;
  memo: string;
  rpcUrl?: string;
  fetchFn?: FetchLike;
  maxPolls?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<MemoReceipt> {
  const url = opts.rpcUrl || DEFAULT_RPC;
  const f = opts.fetchFn || fetch;
  const sleep = opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const signer = await signerFromSecret(opts.secretKey);
  const bh = await rpc(f, url, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  const { signature, wire } = await buildMemoTx(signer, opts.memo, bh.value.blockhash, BigInt(bh.value.lastValidBlockHeight));
  await rpc(f, url, "sendTransaction", [wire, { encoding: "base64", preflightCommitment: "confirmed" }]);
  let confirmed = false;
  const polls = opts.maxPolls ?? 8;
  for (let i = 0; i < polls && !confirmed; i++) {
    if (i > 0) await sleep(opts.pollMs ?? 2000);
    let s: any;
    try {
      s = (await rpc(f, url, "getSignatureStatuses", [[signature]]))?.value?.[0];
    } catch {
      continue; // the transaction is already sent: keep the signature, try the next poll
    }
    if (s?.err) throw new Error(`memo transaction failed: ${JSON.stringify(s.err)}`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) confirmed = true;
  }
  return { signature, signer: signer.address, cluster: clusterOf(url), explorer_url: explorerUrl(signature, url), confirmed };
}

export type SignatureState = "confirmed" | "failed" | "unknown";

/** One getSignatureStatuses call (history included) for up to 256 signatures. */
export async function signatureStates(rpcUrl: string, signatures: string[], fetchFn: FetchLike = fetch): Promise<Record<string, SignatureState>> {
  const out: Record<string, SignatureState> = {};
  if (!signatures.length) return out;
  const st = await rpc(fetchFn, rpcUrl, "getSignatureStatuses", [signatures.slice(0, 256), { searchTransactionHistory: true }]);
  signatures.slice(0, 256).forEach((sig, i) => {
    const s = st?.value?.[i];
    out[sig] = !s ? "unknown" : s.err ? "failed" : s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "unknown";
  });
  return out;
}

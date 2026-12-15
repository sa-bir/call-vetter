// Create the devnet keypair that signs the memo transactions.
// Writes call-vetter-keypair.json (git-ignored, solana-keygen format) and prints the public key.
import { writeFileSync, existsSync } from "node:fs";
import { getBase58Decoder } from "@solana/kit";

const file = process.argv[2] || "call-vetter-keypair.json";
if (existsSync(file)) {
  console.error(`${file} already exists; not overwriting.`);
  process.exit(1);
}
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pk8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const bytes = [...pk8.slice(-32), ...pub];
writeFileSync(file, JSON.stringify(bytes), { mode: 0o600 });
const address = getBase58Decoder().decode(pub);
console.log(`Public key: ${address}`);
console.log(`Saved the secret key to ${file} (keep it out of git).`);
console.log(`\nFund it on devnet:\n  solana airdrop 1 ${address} --url devnet\n  (or paste the address at https://faucet.solana.com)`);
console.log(`\nGive it to the Worker:\n  npx wrangler secret put VETTER_SOLANA_SECRET_KEY < ${file}`);
console.log(`For wrangler dev, put VETTER_SOLANA_SECRET_KEY=<the JSON array> in .dev.vars`);

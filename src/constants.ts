// Constants shared by the Worker and its tests. They are not in index.ts because the Workers
// runtime refuses an entry module that exports anything but handlers, functions and classes.

/** Row key in the `rate` table for vets started for users today (UTC), all addresses together. It cannot collide with an IP address. */
export const USER_VETS_KEY = "user-vets/utc-day";

export const UNKNOWN_TOKEN = "unknown token: CoinGecko has no record of this mint on Solana. Nothing was run or stored.";

/** A memo still unconfirmed this long after it was sent has expired (a blockhash lives about 90 seconds). */
export const MEMO_EXPIRED_AFTER_MS = 10 * 60_000;

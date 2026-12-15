// Subrequest budget of one Worker invocation.
//
// The free Workers plan allows 50 subrequests (outbound fetches) per invocation. One vet makes
// model calls, CoinGecko calls and, last, the Solana RPC calls of the memo. If the earlier calls
// use the whole allowance the memo cannot be sent and the verdict is not pre-registered (seen
// live on 2026-12-15, when one cron run vetted two tokens). So every outbound fetch of a vet goes
// through one counter, and the calls before the memo may not use the part reserved for it.

import type { FetchLike } from "./coingecko.js";

/** The platform limit on the free plan. */
export const PLATFORM_SUBREQUESTS = 50;
/** Left unused for anything not counted here. */
export const SLACK = 6;
/** What one invocation's counted fetches may use in total. */
export const INVOCATION_BUDGET = PLATFORM_SUBREQUESTS - SLACK; // 44
/** Reserved for the memo: getLatestBlockhash + sendTransaction + up to MEMO_MAX_POLLS status polls, and 2 spare. */
export const MEMO_MAX_POLLS = 8;
export const MEMO_RESERVE = 2 + MEMO_MAX_POLLS + 2; // 12

export class BudgetError extends Error {}

export class SubrequestBudget {
  used = 0;
  constructor(readonly limit = INVOCATION_BUDGET, readonly memoReserve = MEMO_RESERVE) {}

  /** For model, CoinGecko and list calls: refuses once only the memo's reserve is left. */
  get fetch(): FetchLike {
    return this.wrap(this.limit - this.memoReserve);
  }

  /** For the memo's RPC calls: may use everything up to the limit. */
  get memoFetch(): FetchLike {
    return this.wrap(this.limit);
  }

  /** For work done after the memo (snapshots in the same cron run): whatever is left, up to the limit. */
  get restFetch(): FetchLike {
    return this.wrap(this.limit);
  }

  private wrap(cap: number): FetchLike {
    return (url, init) => {
      if (this.used >= cap) return Promise.reject(new BudgetError("subrequest budget of this run is used up"));
      this.used++;
      return fetch(url as any, init);
    };
  }
}

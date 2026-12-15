import type { ClaimChallenge } from "@payline/stellar";
import type { Db } from "../db/index.js";

/** Single-use SEP-10 challenges, kept in `sep10_challenges`. Old rows are pruned as new ones arrive. */
export function claimChallenge(db: Db): ClaimChallenge {
  return async ({ txHash, account, expiresAt }) => {
    const used = await db.query(
      "insert into sep10_challenges (tx_hash, account, expires_at) values ($1, $2, $3) on conflict do nothing",
      [txHash, account, expiresAt],
    );
    await db.query("delete from sep10_challenges where expires_at < now() - interval '1 hour'");
    return used.rowCount === 1;
  };
}

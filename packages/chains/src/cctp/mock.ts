import { DOMAIN } from "./constants.js";
import { evmAddressToBytes32, hexToBytes } from "./bytes.js";
import type { BurnIntent } from "./evm.js";
import { encodeBurnMessageV2, type BurnMessageV2 } from "./message.js";

/**
 * The message Circle would attest for a burn built from this intent, for tests
 * and the mocked smoke path only. Real messages and attestations come from
 * Circle's attestation service; nothing on Stellar accepts this one, because
 * it carries no valid attester signature.
 */
export function mockBurnMessage(
  intent: BurnIntent,
  o: { nonce: `0x${string}`; feeExecuted?: bigint; messageSender?: `0x${string}`; finalityThresholdExecuted?: number; tweak?: (m: BurnMessageV2) => BurnMessageV2 },
): `0x${string}` {
  const zero = `0x${"00".repeat(32)}` as const;
  const sender = o.messageSender ?? (`0x${"00".repeat(12)}${"ab".repeat(20)}` as const);
  const message: BurnMessageV2 = {
    version: 1,
    sourceDomain: intent.sourceDomain,
    destinationDomain: DOMAIN.stellar,
    nonce: o.nonce,
    // Circle sets these to the source and destination TokenMessenger; PayLine does not check them.
    sender: zero,
    recipient: zero,
    destinationCaller: intent.destinationCaller,
    minFinalityThreshold: intent.minFinalityThreshold,
    finalityThresholdExecuted: o.finalityThresholdExecuted ?? intent.minFinalityThreshold,
    body: {
      version: 1,
      burnToken: evmAddressToBytes32(intent.burnToken),
      mintRecipient: intent.mintRecipient,
      amount: intent.amount,
      messageSender: sender,
      maxFee: intent.maxFee,
      feeExecuted: o.feeExecuted ?? 0n,
      expirationBlock: 0n,
      hookData: hexToBytes(intent.hookData),
    },
  };
  return encodeBurnMessageV2(o.tweak ? o.tweak(message) : message);
}

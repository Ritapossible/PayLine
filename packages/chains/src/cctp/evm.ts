import { encodeFunctionData } from "viem";
import { bytesToHex, CctpFormatError, contractStrkeyToBytes32 } from "./bytes.js";
import { DOMAIN, FINALITY, MAX_BURN_UNITS, SOURCES, STELLAR_TESTNET, type SourceChain } from "./constants.js";
import { buildForwarderHookData, paylinePayload } from "./hook.js";

/** ERC-20 approve, so TokenMessengerV2 can burn the employer's USDC. */
export const ERC20_APPROVE_ABI = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/**
 * TokenMessengerV2.depositForBurnWithHook, parameters in the order of Circle's
 * contract interfaces page (https://developers.circle.com/cctp/references/contract-interfaces).
 */
export const DEPOSIT_FOR_BURN_WITH_HOOK_ABI = [
  {
    type: "function",
    name: "depositForBurnWithHook",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "destinationDomain", type: "uint32" },
      { name: "mintRecipient", type: "bytes32" },
      { name: "burnToken", type: "address" },
      { name: "destinationCaller", type: "bytes32" },
      { name: "maxFee", type: "uint256" },
      { name: "minFinalityThreshold", type: "uint32" },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

export interface EvmCall {
  readonly chainId: number;
  readonly to: `0x${string}`;
  readonly data: `0x${string}`;
  readonly value: "0";
}

export interface BurnIntentInput {
  readonly sourceChain: SourceChain;
  readonly intentId: string;
  /** 6-decimal USDC units. */
  readonly amount: bigint;
  readonly maxFee: bigint;
  /** The Stellar account that receives the USDC: PayLine's treasury. */
  readonly treasury: string;
  readonly minFinalityThreshold?: number;
  readonly forwarder?: string;
}

export interface BurnIntent {
  readonly sourceChain: SourceChain;
  readonly sourceDomain: number;
  readonly destinationDomain: number;
  readonly burnToken: `0x${string}`;
  readonly mintRecipient: `0x${string}`;
  readonly destinationCaller: `0x${string}`;
  readonly hookData: `0x${string}`;
  readonly amount: bigint;
  readonly maxFee: bigint;
  readonly minFinalityThreshold: number;
  /** Signed and sent by the employer's own wallet, in this order. PayLine never holds the source-chain key. */
  readonly calls: readonly [approve: EvmCall, burn: EvmCall];
}

/**
 * The two source-chain transactions that send USDC to PayLine's Stellar
 * treasury: approve TokenMessengerV2, then depositForBurnWithHook to Stellar
 * (domain 27) with Circle's CctpForwarder as both mintRecipient and
 * destinationCaller, and the treasury in the hook data, as Circle's Stellar
 * guide requires. Anything else can leave the USDC stuck.
 */
export function buildEvmBurnIntent(input: BurnIntentInput): BurnIntent {
  const source = SOURCES[input.sourceChain];
  if (input.amount <= 0n || input.amount > MAX_BURN_UNITS) throw new CctpFormatError("amount must be more than 0 and at most 10,000,000 USDC");
  if (input.maxFee < 0n || input.maxFee >= input.amount) throw new CctpFormatError("max fee must be less than the amount");
  const minFinalityThreshold = input.minFinalityThreshold ?? FINALITY.standard;
  const forwarder = contractStrkeyToBytes32(input.forwarder ?? STELLAR_TESTNET.cctpForwarder);
  const hookData = bytesToHex(buildForwarderHookData(input.treasury, paylinePayload(input.intentId)));

  const approve: EvmCall = {
    chainId: source.chainId,
    to: source.usdc,
    data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [source.tokenMessengerV2, input.amount] }),
    value: "0",
  };
  const burn: EvmCall = {
    chainId: source.chainId,
    to: source.tokenMessengerV2,
    data: encodeFunctionData({
      abi: DEPOSIT_FOR_BURN_WITH_HOOK_ABI,
      functionName: "depositForBurnWithHook",
      args: [input.amount, DOMAIN.stellar, forwarder, source.usdc, forwarder, input.maxFee, minFinalityThreshold, hookData],
    }),
    value: "0",
  };
  return {
    sourceChain: input.sourceChain,
    sourceDomain: source.domain,
    destinationDomain: DOMAIN.stellar,
    burnToken: source.usdc,
    mintRecipient: forwarder,
    destinationCaller: forwarder,
    hookData,
    amount: input.amount,
    maxFee: input.maxFee,
    minFinalityThreshold,
    calls: [approve, burn],
  };
}

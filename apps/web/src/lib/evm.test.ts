import { describe, expect, it } from "vitest";
import { EVM_CHAINS, balanceOfData, formatUsdc6, hexChainId } from "./evm";

describe("evm helpers", () => {
  it("only offers the two testnets", () => {
    expect(Object.values(EVM_CHAINS).map((c) => c.chainId).sort((a, b) => a - b)).toEqual([84532, 11155111]);
    expect(hexChainId(84532)).toBe("0x14a34");
  });
  it("builds balanceOf calldata and reads 6-decimal USDC", () => {
    expect(balanceOfData("0x00000000000000000000000000000000000000Ab")).toBe(`0x70a08231${"0".repeat(62)}ab`);
    expect(() => balanceOfData("nope")).toThrow(/not an EVM address/);
    expect(formatUsdc6("0x")).toBe("0.00");
    expect(formatUsdc6(`0x${(12_345_678n).toString(16)}`)).toBe("12.34");
  });
});

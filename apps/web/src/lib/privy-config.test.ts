import { describe, expect, it } from "vitest";
import { validPrivyAppId } from "./privy-config";

describe("validPrivyAppId", () => {
  it("accepts a 25-character Privy app ID and trims it", () => {
    expect(validPrivyAppId(" abcdefghijklmnopqrstuvwxy ")).toBe("abcdefghijklmnopqrstuvwxy");
  });

  it("treats a missing or malformed ID as off", () => {
    expect(validPrivyAppId(undefined)).toBe("");
    expect(validPrivyAppId("")).toBe("");
    expect(validPrivyAppId("your-privy-app-id")).toBe("");
    expect(validPrivyAppId("abcdefghijklmnopqrstuvwxyz")).toBe("");
  });
});

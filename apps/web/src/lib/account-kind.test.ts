import { describe, expect, it } from "vitest";
import { accountKindOf } from "./account-kind";

describe("accountKindOf", () => {
  it("asks nobody to choose while the account loads", () => {
    expect(accountKindOf(undefined, null)).toEqual({ kind: null, supported: false });
  });
  it("gives an API without account types the full business dashboard and no welcome step", () => {
    expect(accountKindOf({}, null)).toEqual({ kind: "business", supported: false });
  });
  it("asks when the API supports account types and none is chosen", () => {
    expect(accountKindOf({ kind: null }, null)).toEqual({ kind: null, supported: true });
  });
  it("uses the saved type", () => {
    expect(accountKindOf({ kind: "individual" }, null)).toEqual({ kind: "individual", supported: true });
  });
  it("follows a choice just saved before the account reloads", () => {
    expect(accountKindOf({ kind: null }, "business")).toEqual({ kind: "business", supported: true });
  });
});

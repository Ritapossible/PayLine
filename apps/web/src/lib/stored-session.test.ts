import { describe, expect, it } from "vitest";
import { parseStored } from "./stored-session";

const NOW = 1_800_000_000_000;
const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

describe("parseStored", () => {
  it("keeps a sample session", () => {
    expect(parseStored(JSON.stringify({ mode: "sample" }), NOW, false)).toEqual({ mode: "sample" });
  });

  it("reads a wallet session saved before email sign-in existed", () => {
    const raw = JSON.stringify({ mode: "live", token: "t", account: G, expiresAt: NOW + 1 });
    expect(parseStored(raw, NOW, false)).toEqual({ mode: "live", via: "stellar", token: "t", account: G, expiresAt: NOW + 1, wallet: "freighter" });
  });

  it("remembers which wallet signs: Albedo, or Freighter for anything else", () => {
    const albedo = JSON.stringify({ mode: "live", via: "stellar", token: "t", account: G, expiresAt: NOW + 1, wallet: "albedo" });
    expect(parseStored(albedo, NOW, false)).toMatchObject({ via: "stellar", wallet: "albedo" });
    const odd = JSON.stringify({ mode: "live", via: "stellar", token: "t", account: G, expiresAt: NOW + 1, wallet: "<script>" });
    expect(parseStored(odd, NOW, false)).toMatchObject({ wallet: "freighter" });
    expect(parseStored(JSON.stringify({ mode: "live", via: "privy", account: G, wallet: "albedo" }), NOW, true)).toEqual({
      mode: "live",
      via: "privy",
      account: G,
      wallet: "albedo",
    });
    expect(parseStored(JSON.stringify({ mode: "live", via: "privy", account: G, wallet: "other" }), NOW, true)).toEqual({ mode: "live", via: "privy", account: G });
  });

  it("drops an expired wallet session", () => {
    const raw = JSON.stringify({ mode: "live", via: "stellar", token: "t", account: G, expiresAt: NOW - 1 });
    expect(parseStored(raw, NOW, true)).toBeNull();
  });

  it("keeps an email session with or without a linked wallet", () => {
    expect(parseStored(JSON.stringify({ mode: "live", via: "privy", account: null }), NOW, true)).toEqual({ mode: "live", via: "privy", account: null });
    expect(parseStored(JSON.stringify({ mode: "live", via: "privy", account: G }), NOW, true)).toEqual({ mode: "live", via: "privy", account: G });
  });

  it("drops an email session when this build has no Privy app ID", () => {
    expect(parseStored(JSON.stringify({ mode: "live", via: "privy", account: G }), NOW, false)).toBeNull();
  });

  it("drops anything malformed", () => {
    expect(parseStored(null, NOW, true)).toBeNull();
    expect(parseStored("{", NOW, true)).toBeNull();
    expect(parseStored("[]", NOW, true)).toBeNull();
    expect(parseStored(JSON.stringify({ mode: "live", via: "other", token: "t", account: G, expiresAt: NOW + 1 }), NOW, true)).toBeNull();
    expect(parseStored(JSON.stringify({ mode: "live", account: G, expiresAt: NOW + 1 }), NOW, true)).toBeNull();
  });
});

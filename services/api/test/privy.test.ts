import { describe, expect, it } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { PrivyTokenError, PrivyVerifier } from "../src/privy.js";

const APP = "clpaylinetestapp0001";

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
  const verifier = new PrivyVerifier({ appId: APP, keys: createLocalJWKSet({ keys: [jwk] }) });
  const sign = (claims: { sub?: string; aud?: string; iss?: string; exp?: string }) => {
    const jwt = new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuedAt().setExpirationTime(claims.exp ?? "1h");
    if (claims.iss !== "") jwt.setIssuer(claims.iss ?? "privy.io");
    if (claims.aud !== "") jwt.setAudience(claims.aud ?? APP);
    if (claims.sub !== "") jwt.setSubject(claims.sub ?? "did:privy:cm4abcdef0123");
    return jwt.sign(privateKey);
  };
  return { verifier, sign };
}

describe("PrivyVerifier", () => {
  it("returns the Privy user id for a valid token", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({}))).resolves.toBe("did:privy:cm4abcdef0123");
  });

  it("refuses another app's token, another issuer, an expired token and a missing user", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ aud: "someotherapp123" }))).rejects.toBeInstanceOf(PrivyTokenError);
    await expect(verifier.verify(await sign({ iss: "evil.example" }))).rejects.toBeInstanceOf(PrivyTokenError);
    await expect(verifier.verify(await sign({ exp: "-1m" }))).rejects.toBeInstanceOf(PrivyTokenError);
    await expect(verifier.verify(await sign({ sub: "" }))).rejects.toThrow("no user");
    await expect(verifier.verify(await sign({ sub: "did:privy:../../x" }))).rejects.toThrow("no user");
  });

  it("refuses a token signed with a key Privy did not publish", async () => {
    const { verifier } = await setup();
    const other = await generateKeyPair("ES256");
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer("privy.io")
      .setAudience(APP)
      .setSubject("did:privy:cm4abcdef0123")
      .setExpirationTime("1h")
      .sign(other.privateKey);
    await expect(verifier.verify(forged)).rejects.toBeInstanceOf(PrivyTokenError);
  });

  it("refuses an HS256 token even with Privy's claims", async () => {
    const { verifier } = await setup();
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("privy.io")
      .setAudience(APP)
      .setSubject("did:privy:cm4abcdef0123")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("x".repeat(32)));
    await expect(verifier.verify(hs)).rejects.toBeInstanceOf(PrivyTokenError);
  });

  it("checks the app id shape up front", () => {
    expect(() => new PrivyVerifier({ appId: "../evil" })).toThrow(/Privy app id/);
  });
});

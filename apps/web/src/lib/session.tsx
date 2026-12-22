"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { feeBump } from "@payline/stellar/fee-bump";
import { API_URL, isUnauthorized, LiveSource, publicApi, type DataSource, type SignedTransaction } from "./source";
import { guardRejections } from "./guard";
import { msUntil, refreshDelay } from "./retry";
import { checkChallenge } from "./sep10";
import { SAMPLE_LABELS, SAMPLE_VIEWER, SampleSource } from "./sample";
import { connectWallet, signWithWallet, WalletError, type WalletKind } from "./wallet";
import { createPasskey, getAssertion, fromB64url, signAuthEntries, toB64url } from "./passkey";
import { usePrivyAuth } from "./privy";
import { parseStored, SESSION_KEY as KEY, type Stored } from "./stored-session";
import type { Me, PasskeyWallet, PreparedTransaction } from "./types";

// Session tokens last an hour on the API; drop ours a minute early.
const TOKEN_LIFETIME_MS = 59 * 60_000;

interface SessionValue {
  ready: boolean;
  session: Stored | null;
  /** True after the session ended on its own (expired or refused by the API), until the next sign-in. */
  ended: boolean;
  source: DataSource | null;
  /**
   * The Stellar account that signs: the wallet in live mode, the sample
   * treasury otherwise. Null for an email or Google session with no wallet
   * linked yet.
   */
  account: string | null;
  /** Whose payees "My pay" shows: the wallet in live mode, the sample payee otherwise. */
  viewer: string | null;
  labelFor(payeeId: number): string | null;
  startSample(): void;
  /** Signs in with a Stellar wallet: Freighter (desktop extension) or Albedo (any browser, phones too). */
  signInWithStellar(wallet?: WalletKind): Promise<void>;
  /** The wallet that signs for this session's Stellar account; null for a passkey wallet or no account. */
  wallet: WalletKind | null;
  /** Email or Google through PayLine's Privy app. Same account as the wallet once linked. */
  signInWithPrivy(): Promise<{ account: string | null }>;
  /** Links a Stellar wallet to an email or Google session, so it can approve money. */
  linkStellarWallet(wallet?: WalletKind): Promise<Me>;
  /**
   * Makes a passkey wallet for an email or Google session and links it, so a
   * fingerprint or face unlock can approve money with no extension. The
   * passkey is asked twice: once to make it, once to prove it signs.
   */
  createPasskeyWallet(dailyLimitUsdc: string): Promise<PasskeyWallet>;
  /** Links email or Google to a wallet session, so either can sign in. */
  linkPrivy(): Promise<Me>;
  /**
   * Approves a prepared transaction: Freighter signs the whole transaction,
   * a passkey wallet signs its authorization entries. Sample mode pauses.
   */
  approve(tx: PreparedTransaction): Promise<SignedTransaction>;
  /**
   * Signs out here, and ends the session on the server so the token stops working.
   * With everywhere, ends every session of this person on every device; that one
   * throws if the server can't be reached, so the person knows it didn't happen.
   */
  signOut(options?: { everywhere?: boolean }): Promise<void>;
  /** Drops a session the API no longer accepts; the dashboard then sends the person to sign in again. */
  expire(): void;
}

export const NEEDS_WALLET = "Link a Stellar wallet first. Approving money always needs your wallet's signature.";
const PASSKEY_CANT_SIGN = "Your passkey wallet approves your own pay settings. This step needs a Stellar wallet such as Freighter.";

function stellarSubject(me: Me): string | null {
  return me.sign_in_methods.find((m) => m.provider === "stellar")?.subject ?? null;
}

/**
 * Proves a Stellar wallet and returns the API's session token for it. The
 * challenge is checked against the API's published signing key before the
 * wallet is asked to sign it.
 */
async function walletToken(kind: WalletKind): Promise<{ account: string; token: string }> {
  const account = await connectWallet(kind);
  const [challenge, serverKey] = await Promise.all([publicApi.stellarChallenge(account), publicApi.stellarSigningKey()]);
  checkChallenge(challenge.transaction, { serverKey, account, homeDomain: new URL(API_URL).host, networkPassphrase: challenge.network_passphrase });
  const signed = await signWithWallet(kind, challenge.transaction, challenge.network_passphrase, account);
  return { account, token: await publicApi.stellarToken(signed) };
}

const SessionContext = createContext<SessionValue | null>(null);

function read(privyConfigured: boolean): Stored | null {
  try {
    return parseStored(window.sessionStorage.getItem(KEY), Date.now(), privyConfigured);
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const privy = usePrivyAuth();
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Stored | null>(null);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    const stored = read(privy.configured);
    setSession(stored);
    // A wallet session that lapsed while the tab was closed: say so on the sign-in page.
    if (!stored && window.sessionStorage.getItem(KEY)) {
      window.sessionStorage.removeItem(KEY);
      setEnded(true);
    }
    setReady(true);
  }, [privy.configured]);

  const save = useCallback((next: Stored | null) => {
    if (next) window.sessionStorage.setItem(KEY, JSON.stringify(next));
    else window.sessionStorage.removeItem(KEY);
    setSession(next);
    if (next) setEnded(false);
  }, []);

  const latest = useRef({ session, privy });
  latest.current = { session, privy };
  const expire = useCallback(() => {
    const current = latest.current.session;
    // Only a live session can expire; a late 401 after sign-out or in sample mode changes nothing.
    if (current?.mode !== "live") return;
    if (current.via === "privy") void latest.current.privy.logout().catch(() => undefined);
    window.sessionStorage.removeItem(KEY);
    setSession(null);
    setEnded(true);
  }, []);

  // A wallet session token lasts an hour: end the session when it does, rather than on the next failed call.
  const expiresAt = session?.mode === "live" && session.via === "stellar" ? session.expiresAt : null;
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setTimeout(expire, msUntil(expiresAt, Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt, expire]);

  const source = useMemo<DataSource | null>(() => {
    if (!session) return null;
    if (session.mode === "sample") return new SampleSource();
    const live = session.via === "privy" ? new LiveSource(privy.getToken) : new LiveSource(session.token);
    // Any 401 (an expired or revoked token, or a Privy sign-in that ended) signs the person out.
    return guardRejections<DataSource>(live, isUnauthorized, expire);
  }, [session, privy.getToken, expire]);

  const value = useMemo<SessionValue>(
    () => ({
      ready,
      session,
      ended,
      source,
      account: session?.mode === "live" ? session.account : null,
      wallet: session?.mode !== "live" || !session.account || session.account.startsWith("C") ? null : (session.wallet ?? "freighter"),
      viewer: session?.mode === "live" ? session.account : session ? SAMPLE_VIEWER : null,
      labelFor: (payeeId) => (session?.mode === "sample" ? (SAMPLE_LABELS[payeeId] ?? null) : null),
      startSample: () => save({ mode: "sample" }),
      async signInWithStellar(wallet: WalletKind = "freighter") {
        const { account, token } = await walletToken(wallet);
        save({ mode: "live", via: "stellar", token, account, expiresAt: Date.now() + TOKEN_LIFETIME_MS, wallet });
      },
      async signInWithPrivy() {
        await privy.login();
        try {
          // The first call signs the person in on the API and makes their account if it is new.
          const me = await new LiveSource(privy.getToken).me();
          const account = stellarSubject(me);
          save({ mode: "live", via: "privy", account });
          return { account };
        } catch (error) {
          await privy.logout().catch(() => undefined);
          throw error;
        }
      },
      async linkStellarWallet(wallet: WalletKind = "freighter") {
        if (session?.mode !== "live" || !source) throw new Error("Sign in first.");
        const { token } = await walletToken(wallet);
        const me = await source.linkSignInMethod(token);
        if (session.via === "privy") save({ ...session, account: stellarSubject(me), wallet });
        return me;
      },
      async createPasskeyWallet(dailyLimitUsdc) {
        if (session?.mode !== "live" || session.via !== "privy" || !source) throw new Error("Sign in with email or Google first.");
        if (session.account) throw new Error("This account already has a Stellar wallet.");
        const challenge = await source.passkeyChallenge();
        const passkey = await createPasskey("PayLine wallet");
        // A second prompt: the new passkey signs the server's challenge, so the wallet is made only for a key that works.
        const proof = await getAssertion(passkey.credentialId, fromB64url(challenge));
        const wallet = await source.createPasskeyWallet({
          credential_id: toB64url(passkey.credentialId),
          public_key: toB64url(passkey.publicKey),
          challenge,
          authenticator_data: toB64url(proof.authenticatorData),
          client_data_json: toB64url(proof.clientDataJSON),
          signature: toB64url(proof.signature),
          daily_limit_usdc: dailyLimitUsdc,
        });
        save({ ...session, account: wallet.contract_id });
        return wallet;
      },
      async linkPrivy() {
        if (session?.mode !== "live" || session.via !== "stellar" || !source) throw new Error("Sign in with your wallet first.");
        await privy.login();
        try {
          return await source.linkSignInMethod(await privy.getToken());
        } finally {
          // This session stays a wallet session; next time, either sign-in opens the same account.
          await privy.logout().catch(() => undefined);
        }
      },
      async approve(tx) {
        if (session?.mode !== "live" || !source) {
          await new Promise((resolve) => setTimeout(resolve, 900));
          return { envelope: "sample-signed-envelope" };
        }
        if (!session.account) throw new Error(NEEDS_WALLET);
        if (tx.sign_with === "auth_entries") {
          // Read the wallet fresh: its rules decide which of its signing rules each entry uses.
          const wallet = await source.passkeyWallet();
          if (wallet.contract_id !== tx.source) throw new WalletError("This step belongs to another wallet.");
          return { auth: await signAuthEntries(tx.xdr, tx.network_passphrase, wallet) };
        }
        if (session.account.startsWith("C")) throw new WalletError(PASSKEY_CANT_SIGN);
        const walletKind: WalletKind = session.wallet ?? "freighter";
        const signed = await signWithWallet(walletKind, tx.xdr, tx.network_passphrase, session.account);
        if (!tx.fee_bump) return { envelope: signed };
        // Testnet's rent is above a plain transaction's fee cap: the same account pays for it in a
        // fee bump, which Freighter shows and signs as a second step. Nobody else pays.
        const inner = TransactionBuilder.fromXDR(signed, tx.network_passphrase);
        if (inner instanceof FeeBumpTransaction) throw new WalletError("Freighter returned a different transaction.");
        const bump = feeBump(inner, session.account, tx.network_passphrase);
        return { envelope: await signWithWallet(walletKind, bump.toXDR(), tx.network_passphrase, session.account) };
      },
      async signOut({ everywhere = false } = {}) {
        if (session?.mode === "live") {
          // Unguarded: a 401 here means the session already ended, which is what signing out wants.
          const live = session.via === "privy" ? new LiveSource(privy.getToken) : new LiveSource(session.token);
          if (everywhere) await live.signOutEverywhere();
          else await live.signOut().catch(() => undefined); // best effort: this device forgets the session either way
          if (session.via === "privy") await privy.logout().catch(() => undefined);
        }
        save(null);
      },
      expire,
    }),
    [ready, session, ended, source, save, privy, expire],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession needs a SessionProvider");
  return value;
}

export interface Loaded<T> {
  data: T | null;
  /** Why the first load failed; null once anything has loaded. */
  error: unknown;
  /** Why the latest refresh failed while older data is still shown; retried automatically. */
  refreshError: unknown;
  loading: boolean;
  reload(): void;
}

/**
 * Loads data from the current source and reloads on demand. A failed refresh
 * keeps the last good data (so a blip never blanks a page or stops its
 * polling), reports `refreshError`, and retries on its own with backoff.
 */
export function useData<T>(load: (source: DataSource) => Promise<T>, deps: readonly unknown[] = []): Loaded<T> {
  const { source } = useSession();
  const [state, setState] = useState<{ data: T | null; error: unknown; refreshError: unknown; loading: boolean }>({
    data: null,
    error: null,
    refreshError: null,
    loading: true,
  });
  const [tick, setTick] = useState(0);
  const hasData = useRef(false);
  const failures = useRef(0);

  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setState((s) => ({ ...s, loading: true }));
    load(source).then(
      (data) => {
        if (cancelled) return;
        hasData.current = true;
        failures.current = 0;
        setState({ data, error: null, refreshError: null, loading: false });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (!hasData.current) {
          setState((s) => ({ ...s, error, loading: false }));
          return;
        }
        setState((s) => ({ ...s, refreshError: error, loading: false }));
        // The session guard handles 401s; anything else is retried while the old data stays up.
        if (!isUnauthorized(error)) retry = setTimeout(() => setTick((t) => t + 1), refreshDelay(failures.current++));
      },
    );
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
    };
    // `load` is a fresh closure on every render; `deps` name what it reads.
  }, [source, tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

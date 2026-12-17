"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { LiveSource, publicApi, type DataSource, type SignedTransaction } from "./source";
import { SAMPLE_VIEWER, SampleSource } from "./sample";
import { connectFreighter, signWithFreighter, WalletError } from "./wallet";
import { createPasskey, getAssertion, fromB64url, signAuthEntries, toB64url } from "./passkey";
import { usePrivyAuth } from "./privy";
import { parseStored, type Stored } from "./stored-session";
import type { Me, PasskeyWallet, PreparedTransaction } from "./types";

const KEY = "payline.session";
// Session tokens last an hour on the API; drop ours a minute early.
const TOKEN_LIFETIME_MS = 59 * 60_000;

interface SessionValue {
  ready: boolean;
  session: Stored | null;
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
  signInWithStellar(): Promise<void>;
  /** Email or Google through PayLine's Privy app. Same account as the wallet once linked. */
  signInWithPrivy(): Promise<{ account: string | null }>;
  /** Links a Stellar wallet to an email or Google session, so it can approve money. */
  linkStellarWallet(): Promise<Me>;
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
  signOut(): void;
}

export const NEEDS_WALLET = "Link a Stellar wallet first. Approving money always needs your wallet's signature.";
const PASSKEY_CANT_SIGN = "Your passkey wallet approves your own pay settings. This step needs a Stellar wallet such as Freighter.";

function stellarSubject(me: Me): string | null {
  return me.sign_in_methods.find((m) => m.provider === "stellar")?.subject ?? null;
}

/** Proves a Freighter wallet and returns the API's session token for it. */
async function walletToken(): Promise<{ account: string; token: string }> {
  const account = await connectFreighter();
  const challenge = await publicApi.stellarChallenge(account);
  const signed = await signWithFreighter(challenge.transaction, challenge.network_passphrase, account);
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

  useEffect(() => {
    setSession(read(privy.configured));
    setReady(true);
  }, [privy.configured]);

  const save = useCallback((next: Stored | null) => {
    if (next) window.sessionStorage.setItem(KEY, JSON.stringify(next));
    else window.sessionStorage.removeItem(KEY);
    setSession(next);
  }, []);

  const source = useMemo<DataSource | null>(() => {
    if (!session) return null;
    if (session.mode === "sample") return new SampleSource();
    return session.via === "privy" ? new LiveSource(privy.getToken) : new LiveSource(session.token);
  }, [session, privy.getToken]);

  const value = useMemo<SessionValue>(
    () => ({
      ready,
      session,
      source,
      account: session?.mode === "live" ? session.account : null,
      viewer: session?.mode === "live" ? session.account : session ? SAMPLE_VIEWER : null,
      labelFor: (payeeId) => (source instanceof SampleSource ? (source.labels[payeeId] ?? null) : null),
      startSample: () => save({ mode: "sample" }),
      async signInWithStellar() {
        const { account, token } = await walletToken();
        save({ mode: "live", via: "stellar", token, account, expiresAt: Date.now() + TOKEN_LIFETIME_MS });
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
      async linkStellarWallet() {
        if (session?.mode !== "live" || !source) throw new Error("Sign in first.");
        const { token } = await walletToken();
        const me = await source.linkSignInMethod(token);
        if (session.via === "privy") save({ ...session, account: stellarSubject(me) });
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
        return { envelope: await signWithFreighter(tx.xdr, tx.network_passphrase, session.account) };
      },
      signOut() {
        if (session?.mode === "live" && session.via === "privy") void privy.logout().catch(() => undefined);
        save(null);
      },
    }),
    [ready, session, source, save, privy],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession needs a SessionProvider");
  return value;
}

/** Loads data from the current source and reloads on demand. */
export function useData<T>(load: (source: DataSource) => Promise<T>, deps: readonly unknown[] = []) {
  const { source } = useSession();
  const [state, setState] = useState<{ data: T | null; error: unknown; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    load(source).then(
      (data) => !cancelled && setState({ data, error: null, loading: false }),
      (error: unknown) => !cancelled && setState({ data: null, error, loading: false }),
    );
    return () => {
      cancelled = true;
    };
  }, [source, tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

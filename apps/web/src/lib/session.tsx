"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { LiveSource, publicApi, type DataSource } from "./source";
import { SAMPLE_VIEWER, SampleSource } from "./sample";
import { connectFreighter, signWithFreighter } from "./wallet";

type Stored = { mode: "sample" } | { mode: "live"; token: string; account: string; expiresAt: number };

const KEY = "payline.session";
// Session tokens last an hour on the API; drop ours a minute early.
const TOKEN_LIFETIME_MS = 59 * 60_000;

interface SessionValue {
  ready: boolean;
  session: Stored | null;
  source: DataSource | null;
  /** The Stellar account that signs: the wallet in live mode, the sample treasury otherwise. */
  account: string | null;
  /** Whose payees "My pay" shows: the wallet in live mode, the sample payee otherwise. */
  viewer: string | null;
  labelFor(payeeId: number): string | null;
  startSample(): void;
  signInWithStellar(): Promise<void>;
  /** Signs a prepared transaction: Freighter in live mode, a short pause in sample mode. */
  sign(xdr: string, networkPassphrase: string): Promise<string>;
  signOut(): void;
}

const SessionContext = createContext<SessionValue | null>(null);

function read(): Stored | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Stored;
    if (parsed.mode === "live" && parsed.expiresAt < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Stored | null>(null);

  useEffect(() => {
    setSession(read());
    setReady(true);
  }, []);

  const save = useCallback((next: Stored | null) => {
    if (next) window.sessionStorage.setItem(KEY, JSON.stringify(next));
    else window.sessionStorage.removeItem(KEY);
    setSession(next);
  }, []);

  const source = useMemo<DataSource | null>(() => {
    if (!session) return null;
    return session.mode === "sample" ? new SampleSource() : new LiveSource(session.token);
  }, [session]);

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
        const account = await connectFreighter();
        const challenge = await publicApi.stellarChallenge(account);
        const signed = await signWithFreighter(challenge.transaction, challenge.network_passphrase, account);
        const token = await publicApi.stellarToken(signed);
        save({ mode: "live", token, account, expiresAt: Date.now() + TOKEN_LIFETIME_MS });
      },
      async sign(xdr, networkPassphrase) {
        if (session?.mode !== "live") {
          await new Promise((resolve) => setTimeout(resolve, 900));
          return "sample-signed-envelope";
        }
        return signWithFreighter(xdr, networkPassphrase, session.account);
      },
      signOut: () => save(null),
    }),
    [ready, session, source, save],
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

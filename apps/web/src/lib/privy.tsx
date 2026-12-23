"use client";

import dynamic from "next/dynamic";
import { validPrivyAppId, waitWithTimeout } from "./privy-config";
import { Component, createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";

const RAW_APP_ID = process.env["NEXT_PUBLIC_PRIVY_APP_ID"];

/**
 * PayLine's own Privy app. Unset, or not a Privy app ID, means email and
 * Google sign-in is off and the app is wallet-only.
 */
export const PRIVY_APP_ID = validPrivyAppId(RAW_APP_ID);

if (RAW_APP_ID?.trim() && !PRIVY_APP_ID) {
  console.warn("NEXT_PUBLIC_PRIVY_APP_ID is not a Privy app ID (25 letters and digits), so email and Google sign-in is off.");
}

export interface PrivyApi {
  /** Opens Privy's email and Google modal; resolves once the person is signed in. */
  login(): Promise<void>;
  getAccessToken(): Promise<string | null>;
  /** Privy's identity token, which carries the verified email; null when identity tokens are off. */
  getIdentityToken(): Promise<string | null>;
  logout(): Promise<void>;
}

export interface PrivyAuth {
  /** Whether this build has a Privy app ID. */
  configured: boolean;
  login(): Promise<void>;
  /** A fresh Privy access token, used as the bearer token on API calls. */
  getToken(): Promise<string>;
  /** Privy's identity token (with the verified email), or null. */
  identityToken(): Promise<string | null>;
  logout(): Promise<void>;
}

const OFF: PrivyAuth = {
  configured: false,
  login: () => Promise.reject(new Error("Email and Google sign-in isn't set up here.")),
  getToken: () => Promise.reject(new Error("Email and Google sign-in isn't set up here.")),
  identityToken: () => Promise.resolve(null),
  logout: () => Promise.resolve(),
};

const PrivyContext = createContext<PrivyAuth>(OFF);

const PrivyBridge = dynamic(() => import("./privy-bridge"), { ssr: false });

const UNAVAILABLE = "Email and Google sign-in isn't available right now. Use your Stellar wallet.";
/** How long to wait for Privy to load before telling the person, rather than spinning forever. */
const LOAD_TIMEOUT_MS = 20_000;

interface Waiter {
  resolve(api: PrivyApi): void;
  reject(error: Error): void;
}

/** Waits for Privy to load, so a restored session can fetch a token straight away. */
function useDeferredApi() {
  const api = useRef<PrivyApi | null>(null);
  const waiters = useRef<Waiter[]>([]);
  const [failed, setFailed] = useState(false);

  const onApi = useCallback((next: PrivyApi) => {
    api.current = next;
    for (const waiter of waiters.current.splice(0)) waiter.resolve(next);
  }, []);

  const onFail = useCallback(() => {
    for (const waiter of waiters.current.splice(0)) waiter.reject(new Error(UNAVAILABLE));
    setFailed(true);
  }, []);

  const whenReady = useCallback(() => {
    if (api.current) return Promise.resolve(api.current);
    if (failed) return Promise.reject(new Error(UNAVAILABLE));
    return waitWithTimeout(waiters.current, LOAD_TIMEOUT_MS);
  }, [failed]);

  return { onApi, onFail, failed, whenReady };
}

/** If Privy fails to start, the app carries on wallet-only instead of crashing. */
class Contain extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.warn("Email and Google sign-in failed to start, so the app is wallet-only.", error);
    this.props.onFail();
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function PrivyAuthProvider({ children }: { children: ReactNode }) {
  if (!PRIVY_APP_ID) return <>{children}</>;
  return <ConfiguredProvider appId={PRIVY_APP_ID}>{children}</ConfiguredProvider>;
}

function ConfiguredProvider({ appId, children }: { appId: string; children: ReactNode }) {
  const { onApi, onFail, failed, whenReady } = useDeferredApi();

  const value = useMemo<PrivyAuth>(
    () => ({
      configured: !failed,
      login: async () => (await whenReady()).login(),
      async getToken() {
        const token = await (await whenReady()).getAccessToken();
        if (!token) throw new Error("Your email or Google sign-in has ended. Sign in again.");
        return token;
      },
      identityToken: async () => (await whenReady()).getIdentityToken(),
      logout: async () => (await whenReady()).logout(),
    }),
    [failed, whenReady],
  );

  return (
    <PrivyContext.Provider value={value}>
      {children}
      <Contain onFail={onFail}>
        <PrivyBridge appId={appId} onApi={onApi} />
      </Contain>
    </PrivyContext.Provider>
  );
}

export function usePrivyAuth(): PrivyAuth {
  return useContext(PrivyContext);
}

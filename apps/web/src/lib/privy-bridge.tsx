"use client";

import { useEffect, useRef } from "react";
import { PrivyProvider, useLogin, usePrivy } from "@privy-io/react-auth";
import type { PrivyApi } from "./privy";

interface Pending {
  resolve(): void;
  reject(error: Error): void;
}

function loginError(code: string): Error {
  if (code === "exited_auth_flow") return new Error("Sign-in was closed before it finished.");
  return new Error(`Email or Google sign-in failed (${code}).`);
}

/** Reports Privy's login, token and logout functions once Privy is ready. */
function Reporter({ onApi }: { onApi: (api: PrivyApi) => void }) {
  const { ready, getAccessToken, logout } = usePrivy();
  const pending = useRef<Pending | null>(null);
  const { login } = useLogin({
    onComplete: () => {
      pending.current?.resolve();
      pending.current = null;
    },
    onError: (code) => {
      pending.current?.reject(loginError(code));
      pending.current = null;
    },
  });

  useEffect(() => {
    if (!ready) return;
    onApi({
      login: () =>
        new Promise<void>((resolve, reject) => {
          pending.current?.reject(new Error("Sign-in was restarted."));
          pending.current = { resolve, reject };
          login();
        }),
      getAccessToken,
      logout,
    });
  }, [ready, login, getAccessToken, logout, onApi]);

  return null;
}

/**
 * Privy's provider and login modal. Loaded on demand, and only when an app
 * ID is set, so wallet-only builds never ship Privy's code. Email and Google
 * only: no embedded wallet is created, because money is approved by the
 * person's own Stellar wallet.
 */
export default function PrivyBridge({ appId, onApi }: { appId: string; onApi: (api: PrivyApi) => void }) {
  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: ["email", "google"],
        appearance: { theme: "light", accentColor: "#111111", landingHeader: "Sign in to PayLine" },
        embeddedWallets: { ethereum: { createOnLogin: "off" }, solana: { createOnLogin: "off" } },
      }}
    >
      <Reporter onApi={onApi} />
    </PrivyProvider>
  );
}

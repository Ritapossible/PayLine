"use client";

import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { usePrivyAuth } from "./privy";
import { useData, useSession, type Loaded } from "./session";
import type { AccountKind, Me } from "./types";

interface AccountValue {
  me: Loaded<Me>;
  /** Business or individual; null until the person chooses (then /app/welcome asks). */
  kind: AccountKind | null;
}

const AccountContext = createContext<AccountValue | null>(null);

/** Loads the signed-in account once for the whole dashboard, and records the email Privy verified. */
export function AccountProvider({ children }: { children: ReactNode }) {
  const me = useData((s) => s.me());
  const value: AccountValue = { me, kind: (me.data?.organization.kind as AccountKind | null | undefined) ?? null };
  return (
    <AccountContext.Provider value={value}>
      <EmailSync me={me} />
      {children}
    </AccountContext.Provider>
  );
}

export function useAccount(): AccountValue {
  const value = useContext(AccountContext);
  if (!value) throw new Error("useAccount is used outside the dashboard");
  return value;
}

/**
 * Email and Google sign-ins: sends Privy's identity token once, so the API
 * stores the email Privy verified. Invites by email find people by it.
 * Nothing happens when Privy's identity tokens are off.
 */
function EmailSync({ me }: { me: Loaded<Me> }) {
  const { session, source } = useSession();
  const privy = usePrivyAuth();
  const tried = useRef(false);
  const hasPrivy = me.data?.sign_in_methods.some((m) => m.provider === "privy") ?? false;
  const { reload } = me;
  useEffect(() => {
    if (tried.current || session?.mode !== "live" || !source || !me.data || me.data.email || !hasPrivy || !privy.configured) return;
    tried.current = true;
    privy
      .identityToken()
      .then((token) => (token ? source.verifyEmail(token) : null))
      .then((updated) => updated && reload())
      .catch(() => undefined);
  }, [session, source, me.data, hasPrivy, privy, reload]);
  return null;
}

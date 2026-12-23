import type { AccountKind } from "./types";

export type OrgKind = { kind?: AccountKind | null };

/**
 * The account type to show. A choice just saved wins until the account
 * reloads; an API that predates account types (no `kind` at all) gets the full
 * business dashboard, as before, and nobody is asked to choose.
 */
export function accountKindOf(org: OrgKind | undefined, chosen: AccountKind | null): { kind: AccountKind | null; supported: boolean } {
  const supported = org !== undefined && "kind" in org;
  if (chosen) return { kind: chosen, supported };
  if (org === undefined) return { kind: null, supported };
  return { kind: supported ? (org.kind ?? null) : "business", supported };
}

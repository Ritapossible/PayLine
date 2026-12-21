/** SIGNING_KEY from a stellar.toml (SEP-1), or null. */
export function signingKeyFromToml(toml: string): string | null {
  const match = /^\s*SIGNING_KEY\s*=\s*"([A-Z2-7]{56})"\s*$/m.exec(toml);
  return match?.[1] ?? null;
}

/** Privy app IDs are 25 letters and digits; Privy refuses to start with anything else. */
export function validPrivyAppId(value: string | undefined): string {
  const id = (value ?? "").trim();
  return /^[a-z0-9]{25}$/i.test(id) ? id : "";
}

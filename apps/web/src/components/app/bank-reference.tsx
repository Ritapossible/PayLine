import { Mono } from "@/components/ui";

/** The anchor's prefix for a sandbox transfer it marked paid itself (services/anchor/src/sandbox.ts). */
const SANDBOX_ASSUMED_PREFIX = "sandbox-assumed-";

/**
 * A bank reference as the receipt holds it. Nomba's public sandbox takes a transfer but can
 * never report it paid, so the hosted demo's anchor marks it paid after two minutes; that
 * reference says so, and so does this line. It is never shown as a bank's confirmation.
 */
export function BankReference({ value }: { value: string | null | undefined }) {
  if (!value) return <>Not yet</>;
  if (!value.startsWith(SANDBOX_ASSUMED_PREFIX)) return <Mono>{value}</Mono>;
  return (
    <span className="inline-flex flex-col items-end gap-0.5 text-right">
      <Mono>{value.slice(SANDBOX_ASSUMED_PREFIX.length)}</Mono>
      <span className="text-xs text-muted">Sandbox: marked paid by PayLine, not confirmed by a bank</span>
    </span>
  );
}


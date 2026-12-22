"use client";

import Link from "next/link";
import { useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, Copy, Loader2 } from "lucide-react";

import { cx } from "@/lib/cx";

export { cx };

type Variant = "primary" | "secondary" | "ghost" | "danger";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-ink text-white hover:bg-ink-soft shadow-[0_1px_0_rgb(255_255_255/0.08)_inset]",
  secondary: "bg-card text-ink border border-line-strong hover:border-ink/40",
  ghost: "text-ink hover:bg-ink/5",
  danger: "bg-card text-bad border border-bad/30 hover:bg-bad-soft",
};
const SIZES = { sm: "h-9 px-4 text-sm", md: "h-11 px-5 text-[0.95rem]", lg: "h-13 px-6 text-base" } as const;

interface ButtonStyle {
  variant?: Variant;
  size?: keyof typeof SIZES;
  arrow?: boolean;
}

function inner(children: ReactNode, arrow: boolean | undefined, variant: Variant, busy?: boolean) {
  return (
    <>
      {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
      <span className="inline-flex items-center gap-2">{children}</span>
      {arrow && (
        <span className={cx("-mr-2 grid size-7 place-items-center rounded-full", variant === "primary" ? "bg-white text-ink" : "bg-ink text-white")}>
          <ArrowRight className="size-3.5" aria-hidden />
        </span>
      )}
    </>
  );
}

const base = "inline-flex items-center justify-center gap-2 rounded-full font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap";

export function Button({ variant = "primary", size = "md", arrow, busy, className, children, disabled, ...rest }: ButtonStyle & ComponentProps<"button"> & { busy?: boolean }) {
  return (
    <button className={cx(base, VARIANTS[variant], SIZES[size], className)} disabled={disabled || busy} {...rest}>
      {inner(children, arrow, variant, busy)}
    </button>
  );
}

export function ButtonLink({ variant = "primary", size = "md", arrow, className, children, href, ...rest }: ButtonStyle & ComponentProps<typeof Link>) {
  return (
    <Link href={href} className={cx(base, VARIANTS[variant], SIZES[size], className)} {...rest}>
      {inner(children, arrow, variant)}
    </Link>
  );
}

export function Card({ className, children, ...rest }: ComponentProps<"div">) {
  return (
    <div className={cx("rounded-[var(--radius-card)] border border-line/70 bg-card shadow-[var(--shadow-card)]", className)} {...rest}>
      {children}
    </div>
  );
}

export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cx("text-xs font-semibold uppercase tracking-[0.16em] text-umber", className)}>{children}</p>;
}

type Tone = "neutral" | "ok" | "warn" | "bad" | "info" | "dark";
const TONES: Record<Tone, string> = {
  neutral: "bg-canvas text-muted border-line",
  ok: "bg-ok-soft text-ok border-ok/15",
  warn: "bg-warn-soft text-warn border-warn/15",
  bad: "bg-bad-soft text-bad border-bad/15",
  info: "bg-info-soft text-[#2c5fb3] border-sky/20",
  dark: "bg-ink text-white border-ink",
};

export function Badge({ tone = "neutral", dot, children, className }: { tone?: Tone; dot?: boolean; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium", TONES[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

const STATUS: Record<string, { tone: Tone; label: string }> = {
  awaiting_funds: { tone: "warn", label: "Awaiting funds" },
  awaiting_signature: { tone: "warn", label: "Awaiting signature" },
  funded: { tone: "info", label: "Funded" },
  in_progress: { tone: "info", label: "In progress" },
  settling: { tone: "info", label: "Settling" },
  settled: { tone: "info", label: "Settled on-chain" },
  paying_bank: { tone: "info", label: "Paying bank" },
  paid: { tone: "ok", label: "Paid" },
  completed: { tone: "ok", label: "Completed" },
  partial: { tone: "warn", label: "Partly paid" },
  expired: { tone: "neutral", label: "Expired" },
  refunding: { tone: "warn", label: "Refunding" },
  refunded: { tone: "neutral", label: "Refunded" },
  needs_support: { tone: "bad", label: "Needs support" },
  failed: { tone: "bad", label: "Failed" },
  active: { tone: "ok", label: "Active" },
  invited: { tone: "warn", label: "Invited" },
  prepared: { tone: "warn", label: "Ready to sign" },
  submitting: { tone: "info", label: "Submitting" },
  pending: { tone: "info", label: "Pending" },
  succeeded: { tone: "ok", label: "Confirmed" },
  delivered: { tone: "ok", label: "Delivered" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  verified: { tone: "ok", label: "Matches the contract" },
  mismatch: { tone: "bad", label: "Differs from the contract" },
  not_written: { tone: "neutral", label: "Not on-chain yet" },
  unavailable: { tone: "warn", label: "Stellar RPC unavailable" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as Tone, label: status.replace(/_/g, " ") };
  return (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  );
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  back,
}: {
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** A link back up, shown above the title. */
  back?: { href: string; label: string };
}) {
  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0 max-w-2xl">
        {back && (
          <Link href={back.href} className="mb-5 inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
            <ArrowLeft className="size-4" aria-hidden /> {back.label}
          </Link>
        )}
        {eyebrow && <Eyebrow className="mb-2">{eyebrow}</Eyebrow>}
        <h1 className="text-3xl font-semibold tracking-tight md:text-[2.1rem]">{title}</h1>
        {description && <p className="mt-2 text-[0.95rem] leading-relaxed text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-ink">{label}</span>
      {children}
      {error ? <span className="mt-1.5 block text-xs text-bad">{error}</span> : hint ? <span className="mt-1.5 block text-xs text-muted">{hint}</span> : null}
    </label>
  );
}

const control =
  "h-11 w-full rounded-xl border border-line-strong bg-card px-3.5 text-[0.95rem] text-ink placeholder:text-faint transition-colors hover:border-ink/30 focus:border-ink focus:outline-none";

export function Input({ className, ...rest }: ComponentProps<"input">) {
  return <input className={cx(control, className)} {...rest} />;
}

export function Select({ className, children, ...rest }: ComponentProps<"select">) {
  return (
    <select className={cx(control, "appearance-none bg-[length:16px] bg-[right_0.9rem_center] bg-no-repeat pr-9", className)} style={{ backgroundImage: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236b675f' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")" }} {...rest}>
      {children}
    </select>
  );
}

export function Stat({ label, value, sub, className }: { label: string; value: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <p className="text-xs font-medium uppercase tracking-[0.12em] text-muted">{label}</p>
      <p className="tabular mt-1.5 text-xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-2xl">{value}</p>
      {sub && <p className="mt-1 text-sm text-muted">{sub}</p>}
    </div>
  );
}

export function Row({ label, children, strong }: { label: ReactNode; children: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2.5 text-sm sm:gap-6">
      <dt className="text-muted">{label}</dt>
      <dd className={cx("tabular min-w-0 text-right [overflow-wrap:anywhere]", strong ? "text-base font-semibold" : "font-medium")}>{children}</dd>
    </div>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      // The icon stays small, but the tap area reaches about 40px for a finger.
      className="relative inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-ink/5 hover:text-ink"
      aria-label={label}
    >
      {copied ? <Check className="size-3.5 text-ok" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      <span className="sr-only">{label}</span>
    </button>
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("font-mono text-[0.82rem] tracking-tight", className)}>{children}</span>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-lg bg-canvas-deep", className)} />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      {icon && <div className="mb-4 grid size-12 place-items-center rounded-2xl bg-canvas text-muted">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <p className="mt-1 max-w-sm text-sm text-muted">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "bad" | "ok"; children: ReactNode }) {
  const tones = { info: "bg-info-soft text-[#24508f]", warn: "bg-warn-soft text-warn", bad: "bg-bad-soft text-bad", ok: "bg-ok-soft text-ok" };
  return <div className={cx("rounded-2xl px-4 py-3 text-sm leading-relaxed", tones[tone])}>{children}</div>;
}

export function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  // Each column's name goes in a CSS variable, so on a phone every cell can
  // show its own label when the rows stack as cards (see .table-stack).
  const labels: Record<string, string> = {};
  head.forEach((h, i) => {
    labels[`--col-${i + 1}`] = JSON.stringify(typeof h === "string" ? h : "");
  });
  return (
    <div className="table-stack overflow-x-auto" style={labels as CSSProperties}>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left">
            {head.map((h, i) => (
              <th key={i} className={cx("px-5 py-3 text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted", i === head.length - 1 && "text-right")}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line/70">{children}</tbody>
      </table>
    </div>
  );
}

import Link from "next/link";
import type { ComponentType, ReactNode } from "react";
import { Plus } from "lucide-react";
import { Logo } from "@/components/logo";
import { Card, Eyebrow } from "@/components/ui";
import { cx } from "@/lib/cx";
import { SETTLEMENT_LABEL } from "@/lib/types";

export const AUDIENCE_LINKS = [
  { href: "/personal", label: "Personal" },
  { href: "/business", label: "Business" },
  { href: "/agents", label: "Agents" },
  { href: "/developers", label: "Developers" },
];

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

export function Section({ id, children, className = "" }: { id?: string; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={`scroll-mt-28 px-5 py-20 sm:py-24 ${className}`}>
      <div className="mx-auto max-w-6xl">{children}</div>
    </section>
  );
}

export function SectionIntro({ eyebrow, title, body }: { eyebrow: string; title: ReactNode; body?: string }) {
  return (
    <div className="max-w-2xl">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem] sm:leading-[1.1]">{title}</h2>
      {body && <p className="mt-4 text-lg text-muted">{body}</p>}
    </div>
  );
}

export function Points({ points }: { points: string[] }) {
  return (
    <ul className="mt-6 space-y-3">
      {points.map((p) => (
        <li key={p} className="flex gap-3 text-[0.95rem]">
          <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-ink" />
          <span>{p}</span>
        </li>
      ))}
    </ul>
  );
}

export function Split({ eyebrow, title, body, points, cta, visual, reverse }: { eyebrow: string; title: ReactNode; body: string; points: string[]; cta: ReactNode; visual: ReactNode; reverse?: boolean }) {
  return (
    <div className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
      <div className={cx("min-w-0", reverse && "lg:order-2")}>
        <Eyebrow>{eyebrow}</Eyebrow>
        <h2 className="mt-3 text-3xl font-semibold leading-[1.1] tracking-tight sm:text-[2.6rem]">{title}</h2>
        <p className="mt-4 max-w-lg text-lg leading-relaxed text-muted">{body}</p>
        <Points points={points} />
        <div className="mt-8">{cta}</div>
      </div>
      <div className={cx("min-w-0", reverse && "lg:order-1")}>{visual}</div>
    </div>
  );
}

/** The top of an audience page: badge, headline, lead, actions and a visual. */
export function PageHero({ eyebrow, title, body, actions, visual, note, photo }: { eyebrow: string; title: ReactNode; body: string; actions: ReactNode; visual: ReactNode; note?: string; photo?: ReactNode }) {
  return (
    <section className="px-5 pb-12 pt-14 sm:pt-20">
      <div className="mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-[1.05fr_1fr] [&>*]:min-w-0">
        <div>
          <Eyebrow>{eyebrow} · Live on Stellar testnet</Eyebrow>
          <h1 className="mt-5 text-[2.5rem] font-semibold leading-[1.04] tracking-[-0.035em] sm:text-[3.6rem]">{title}</h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted">{body}</p>
          <div className="mt-9 flex flex-wrap items-center gap-3">{actions}</div>
          {note && <p className="mt-5 text-sm text-muted">{note}</p>}
        </div>
        {visual}
      </div>
      {photo && <div className="mt-16">{photo}</div>}
    </section>
  );
}

export function StepCards({ steps }: { steps: { icon?: Icon; title: string; body: string }[] }) {
  return (
    <ol className={`grid gap-x-8 gap-y-10 border-t border-line pt-8 sm:grid-cols-2 ${steps.length === 3 ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
      {steps.map(({ title, body }, i) => (
        <li key={title}>
          <span className="font-mono text-sm text-umber">{String(i + 1).padStart(2, "0")}</span>
          <p className="mt-3 text-lg font-semibold">{title}</p>
          <p className="mt-1.5 text-[0.95rem] leading-relaxed text-muted">{body}</p>
        </li>
      ))}
    </ol>
  );
}

export function FeatureGrid({ features }: { features: { icon?: Icon; title: string; body: string }[] }) {
  return (
    <Card className="grid overflow-hidden p-0 sm:grid-cols-2 lg:grid-cols-3">
      {features.map(({ title, body }) => (
        <div key={title} className="border-b border-line/70 p-7 sm:border-r [&:nth-child(2n)]:sm:border-r-0 lg:[&:nth-child(2n)]:border-r lg:[&:nth-child(3n)]:border-r-0">
          <p className="font-semibold">{title}</p>
          <p className="mt-2 text-sm leading-relaxed text-muted">{body}</p>
        </div>
      ))}
    </Card>
  );
}

export function FaqList({ items, title = "Good to know", body = "What people ask before their first payout." }: { items: [string, string][]; title?: string; body?: string }) {
  return (
    <div className="grid gap-12 lg:grid-cols-[0.8fr_1.2fr]">
      <div>
        <Eyebrow>Questions</Eyebrow>
        <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">{title}</h2>
        <p className="mt-4 text-muted">{body}</p>
      </div>
      <div className="divide-y divide-line rounded-[var(--radius-card)] border border-line bg-card px-6 shadow-[var(--shadow-card)]">
        {items.map(([q, a]) => (
          <details key={q} className="group py-5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium [&::-webkit-details-marker]:hidden">
              {q}
              <Plus className="size-4 shrink-0 transition-transform group-open:rotate-45" aria-hidden />
            </summary>
            <p className="mt-3 pr-8 text-sm leading-relaxed text-muted">{a}</p>
          </details>
        ))}
      </div>
    </div>
  );
}

export function CtaBand({ title, body, primary, secondary }: { title: ReactNode; body: string; primary: { href: string; label: string }; secondary: { href: string; label: string } }) {
  return (
    <div className="dot-grid relative overflow-hidden rounded-[2.25rem] bg-ink px-8 py-16 text-center text-white sm:px-16">
      <div className="relative">
        <h2 className="mx-auto max-w-2xl text-3xl font-semibold tracking-tight sm:text-5xl">{title}</h2>
        <p className="mx-auto mt-4 max-w-lg text-white/70">{body}</p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Link href={primary.href} className="inline-flex h-13 items-center rounded-full bg-white px-6 font-medium text-ink">
            {primary.label}
          </Link>
          <Link href={secondary.href} className="inline-flex h-13 items-center rounded-full border border-white/25 px-6 font-medium text-white hover:bg-white/10">
            {secondary.label}
          </Link>
        </div>
      </div>
    </div>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-line px-5 pt-14">
      <div className="mx-auto grid max-w-6xl gap-10 pb-12 sm:grid-cols-[1.4fr_1fr_1fr]">
        <div>
          <Logo />
          <p className="mt-4 max-w-xs text-sm leading-relaxed text-muted">USDC to naira payouts on Stellar, for people, businesses, agents and developers.</p>
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Product</p>
          <ul className="mt-3 space-y-0.5 text-sm sm:mt-4 sm:space-y-1">
            {AUDIENCE_LINKS.map((a) => (
              <li key={a.href}>
                <Link href={a.href} className="inline-block py-1.5 hover:underline">
                  {a.label}
                </Link>
              </li>
            ))}
            <li>
              <Link href="/demo" className="inline-block py-1.5 hover:underline">
                Try the demo
              </Link>
            </li>
            <li>
              <Link href="/judge" className="inline-block py-1.5 hover:underline">
                For judges
              </Link>
            </li>
          </ul>
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Build</p>
          <ul className="mt-3 space-y-0.5 text-sm sm:mt-4 sm:space-y-1">
            <li>
              <a href="https://github.com/Ritapossible/payline" className="inline-block py-1.5 hover:underline">
                GitHub
              </a>
            </li>
            <li>
              <a href="https://github.com/Ritapossible/payline/blob/main/API.md" className="inline-block py-1.5 hover:underline">
                API reference
              </a>
            </li>
            <li>
              <Link href="/llms.txt" className="inline-block py-1.5 hover:underline">
                llms.txt for agents
              </Link>
            </li>
            <li>
              <Link href="/receipt/sample" className="inline-block py-1.5 hover:underline">
                Sample receipt
              </Link>
            </li>
            <li>
              <Link href="/sign-in" className="inline-block py-1.5 hover:underline">
                Dashboard
              </Link>
            </li>
          </ul>
        </div>
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-2 border-t border-line py-6 text-xs text-muted sm:flex-row sm:justify-between">
        <span>© 2026 PayLine. Built for Stellar Hacks. Testnet only, not independently audited.</span>
        <span>{SETTLEMENT_LABEL}</span>
      </div>
    </footer>
  );
}

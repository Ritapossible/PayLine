"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { Logo } from "../logo";
import { cx } from "../ui";

const LINKS = [
  { href: "#personal", label: "Personal" },
  { href: "#business", label: "Business" },
  { href: "#agents", label: "Agents" },
  { href: "#developers", label: "Developers" },
  { href: "#faq", label: "FAQ" },
];

export function MarketingNav() {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header className="fixed inset-x-0 top-0 z-50 px-4 pt-4">
      <nav
        className={cx(
          "mx-auto flex h-16 max-w-6xl items-center justify-between rounded-full bg-ink pl-5 pr-2.5 text-white transition-shadow",
          scrolled && "shadow-[var(--shadow-float)]",
        )}
        aria-label="Main"
      >
        <Logo inverted />
        <ul className="hidden items-center gap-1 md:flex">
          {LINKS.map((l) => (
            <li key={l.href}>
              <a href={l.href} className="rounded-full px-3.5 py-2 text-sm text-white/70 transition-colors hover:bg-white/10 hover:text-white">
                {l.label}
              </a>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2">
          <Link href="/receipt/sample" className="hidden rounded-full px-4 py-2 text-sm text-white/80 hover:text-white lg:inline-flex">
            See a receipt
          </Link>
          <Link href="/sign-in" className="inline-flex h-11 items-center rounded-full bg-white px-5 text-sm font-medium text-ink transition-colors hover:bg-canvas">
            Open dashboard
          </Link>
          <button type="button" className="grid size-11 place-items-center rounded-full bg-white/10 md:hidden" onClick={() => setOpen((o) => !o)} aria-label="Menu" aria-expanded={open}>
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>
        </div>
      </nav>
      {open && (
        <div className="mx-auto mt-2 max-w-6xl rounded-3xl bg-ink p-3 text-white md:hidden">
          {LINKS.map((l) => (
            <a key={l.href} href={l.href} onClick={() => setOpen(false)} className="block rounded-2xl px-4 py-3 text-white/80 hover:bg-white/10">
              {l.label}
            </a>
          ))}
        </div>
      )}
    </header>
  );
}

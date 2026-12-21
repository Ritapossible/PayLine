"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { Logo } from "../logo";
import { cx } from "@/lib/cx";

const LINKS = [
  { href: "/personal", label: "Personal" },
  { href: "/business", label: "Business" },
  { href: "/agents", label: "Agents" },
  { href: "/developers", label: "Developers" },
  { href: "/demo", label: "Demo" },
  { href: "/judge", label: "For judges" },
];

export function MarketingNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  useEffect(() => setOpen(false), [pathname]);

  return (
    <header className="sticky top-0 z-50 border-b border-line bg-[#f8f6f2]/95 backdrop-blur-sm">
      <nav className="mx-auto flex h-[4.5rem] max-w-6xl items-center justify-between gap-6 px-5" aria-label="Main">
        <Logo />
        <ul className="hidden items-center gap-7 lg:flex">
          {LINKS.map((l) => (
            <li key={l.href}>
              <Link
                href={l.href}
                aria-current={pathname === l.href ? "page" : undefined}
                className={cx("text-[0.95rem] transition-colors hover:text-ink", pathname === l.href ? "font-medium text-ink" : "text-muted")}
              >
                {l.label}
              </Link>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2.5">
          <Link href="/sign-in" className="inline-flex h-11 items-center rounded-xl bg-ink px-5 text-[0.95rem] font-medium text-white transition-colors hover:bg-ink-soft">
            Launch App
          </Link>
          <button
            type="button"
            className="grid size-11 place-items-center rounded-xl border border-line-strong bg-card lg:hidden"
            onClick={() => setOpen((o) => !o)}
            aria-label={open ? "Close menu" : "Open menu"}
            aria-expanded={open}
          >
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>
        </div>
      </nav>
      {open && (
        <div className="border-t border-line bg-[#f8f6f2] px-5 pb-5 pt-2 lg:hidden">
          <ul className="mx-auto max-w-6xl">
            {LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} className="block border-b border-line py-3.5 text-[1.05rem]">
                  {l.label}
                </Link>
              </li>
            ))}
            <li>
              <Link href="/receipt/sample" className="block py-3.5 text-[1.05rem] text-muted">
                Sample receipt
              </Link>
            </li>
          </ul>
        </div>
      )}
    </header>
  );
}

"use client";

import Link from "next/link";

/** PayLine's mark: a line that leaves one side and lands on the other, in one solid teal. */
export function LogoMark({ className = "size-8", inverted = false }: { className?: string; inverted?: boolean }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="9" fill={inverted ? "#2f2e2b" : "#161616"} />
      <path d="M8 21.5c3.2 0 4.6-11 8-11s4.8 11 8 11" fill="none" stroke="#2ec4c0" strokeWidth="2.6" strokeLinecap="round" />
      <circle cx="8" cy="21.5" r="1.9" fill="#2ec4c0" />
      <circle cx="24" cy="21.5" r="1.9" fill="#2ec4c0" />
    </svg>
  );
}

export function Logo({ href = "/", inverted = false }: { href?: string; inverted?: boolean }) {
  return (
    <Link href={href} className="inline-flex items-center gap-2.5" aria-label="PayLine home">
      <LogoMark inverted={inverted} />
      <span className={`text-[1.05rem] font-semibold tracking-tight ${inverted ? "text-white" : "text-ink"}`}>PayLine</span>
    </Link>
  );
}

"use client";

import Link from "next/link";
import { useId } from "react";

/** PayLine's mark: a line that leaves one side and lands on the other. */
export function LogoMark({ className = "size-8", inverted = false }: { className?: string; inverted?: boolean }) {
  // Each copy needs its own gradient id. With one shared id, a copy inside a
  // hidden menu owns the gradient and every other copy loses its line.
  const id = `pl-mark-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2ec4c0" />
          <stop offset="0.5" stopColor="#5f9cf0" />
          <stop offset="1" stopColor="#d3bb84" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={inverted ? "#2f2e2b" : "#161616"} />
      <path d="M8 21.5c3.2 0 4.6-11 8-11s4.8 11 8 11" fill="none" stroke={`url(#${id})`} strokeWidth="2.6" strokeLinecap="round" />
      <circle cx="8" cy="21.5" r="1.9" fill="#2ec4c0" />
      <circle cx="24" cy="21.5" r="1.9" fill="#d3bb84" />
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

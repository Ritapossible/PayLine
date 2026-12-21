"use client";

import { useEffect, useState } from "react";
import { Timer } from "lucide-react";
import { cx } from "../ui";

/** Seconds left until `until`, ticking. */
export function useCountdown(until: string | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  if (!until) return null;
  return Math.max(0, Math.floor((new Date(until).getTime() - now) / 1000));
}

export function Countdown({ until, label = "Quote holds" }: { until: string | null | undefined; label?: string }) {
  const left = useCountdown(until);
  if (left === null) return null;
  const mm = String(Math.floor(left / 60)).padStart(2, "0");
  const ss = String(left % 60).padStart(2, "0");
  const expired = left === 0;
  return (
    <span className={cx("tabular inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", expired ? "bg-bad-soft text-bad" : left < 60 ? "bg-warn-soft text-warn" : "bg-canvas text-muted")}>
      <Timer className="size-3.5" aria-hidden />
      {expired ? "Quote expired" : `${label} ${mm}:${ss}`}
    </span>
  );
}

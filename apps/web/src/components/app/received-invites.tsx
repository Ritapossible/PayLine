"use client";

import Link from "next/link";
import { Mail } from "lucide-react";
import { Card } from "@/components/ui";
import { useData } from "@/lib/session";
import type { ReceivedInvite } from "@/lib/types";

const NEXT: Record<ReceivedInvite["state"], string> = {
  waiting_for_signup: "",
  waiting_for_wallet: "Make your wallet so they can add you.",
  ready: "Waiting for them to add you to payroll.",
  sending: "They are adding you to payroll now.",
  sent: "Accept it in My pay and choose where your pay goes.",
  accepted: "",
};

/** Businesses that invited this person's email, and what happens next. Shows nothing when there are none. */
export function ReceivedInvites() {
  const invites = useData((s) => s.myInvites());
  // An accepted invite needs nothing more from this person, so it isn't shown.
  const list = (invites.data ?? []).filter((i) => i.state !== "accepted");
  if (list.length === 0) return null;
  return (
    <Card className="p-4 sm:p-5">
      <p className="flex items-center gap-2 text-sm font-medium text-muted">
        <Mail className="size-3.5" aria-hidden /> Invites
      </p>
      <ul className="mt-3 space-y-3">
        {list.map((i) => (
          <li key={i.id} className="text-sm">
            <span className="font-medium">{i.organization}</span> invited you to get paid through PayLine.{" "}
            {i.state === "waiting_for_wallet" ? (
              <Link href="/app/wallet" className="font-medium underline">
                {NEXT[i.state]}
              </Link>
            ) : i.state === "sent" ? (
              <Link href="/app/me" className="font-medium underline">
                {NEXT[i.state]}
              </Link>
            ) : (
              <span className="text-muted">{NEXT[i.state]}</span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

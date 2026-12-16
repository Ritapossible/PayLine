// Product mockups for the landing page. Static, illustrative figures only.

import { BadgeCheck, Bot, Building2, CheckCircle2, Clock, ShieldCheck, Terminal, Wallet } from "lucide-react";
import { Card } from "../ui";
import { cx } from "@/lib/cx";

function Line({ label, value, strong, muted }: { label: string; value: string; strong?: boolean; muted?: boolean }) {
  return (
    <div className="flex items-baseline justify-between py-2 text-sm">
      <span className="text-muted">{label}</span>
      <span className={cx("tabular", strong ? "text-base font-semibold" : "font-medium", muted && "text-muted")}>{value}</span>
    </div>
  );
}

export function HeroVisual() {
  return (
    <div className="relative">
      <div className="dot-grid relative h-[480px] overflow-hidden rounded-[2.25rem] bg-ink sm:h-[560px]">
        <div className="bg-gradient-brand absolute -right-24 -top-24 size-80 rounded-full opacity-60 blur-3xl" />
        <div className="absolute -bottom-28 -left-16 size-72 rounded-full bg-teal/40 blur-3xl" />
        <div className="absolute inset-x-6 top-6 flex items-center justify-between text-xs text-white/60 sm:inset-x-8 sm:top-8">
          <span className="inline-flex items-center gap-2">
            <span className="size-2 animate-pulse rounded-full bg-teal" /> Stellar testnet
          </span>
          <span className="font-mono">USDC → NGN</span>
        </div>

        <Card className="absolute left-6 right-6 top-20 p-5 sm:left-8 sm:right-auto sm:top-24 sm:w-[340px]">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">New payout</p>
            <span className="rounded-full bg-canvas px-2 py-0.5 text-[0.7rem] text-muted">Quote holds 10:00</span>
          </div>
          <p className="tabular mt-3 text-[2rem] font-semibold tracking-tight">₦250,000.00</p>
          <div className="mt-3 flex items-center gap-3 rounded-2xl bg-canvas p-3">
            <div className="grid size-9 place-items-center rounded-xl bg-white text-xs font-semibold">GT</div>
            <div className="min-w-0 text-sm">
              <p className="font-medium">ADAEZE OKAFOR</p>
              <p className="text-muted">Guaranty Trust · ******6789</p>
            </div>
            <BadgeCheck className="ml-auto size-5 shrink-0 text-ok" aria-label="Name checked" />
          </div>
          <div className="mt-3 divide-y divide-line/70">
            <Line label="Our rate vs CBN" value="1.00% below" />
            <Line label="Fee, on its own line" value="0.8239 USDC" />
          </div>
        </Card>

        <Card className="absolute bottom-6 right-6 w-[250px] p-4 shadow-[var(--shadow-float)] sm:bottom-10 sm:right-8">
          <div className="flex items-center gap-2 text-sm font-medium">
            <span className="relative flex size-2.5">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-ok/60" />
              <span className="relative inline-flex size-2.5 rounded-full bg-ok" />
            </span>
            Paid to bank
          </div>
          <p className="mt-2 text-xs text-muted">Receipt written on-chain, then the bank was paid.</p>
          <div className="mt-3 flex items-center justify-between rounded-xl bg-canvas px-3 py-2 font-mono text-[0.72rem] text-muted">
            <span>receipt(Payout(1001))</span>
            <ShieldCheck className="size-4 text-ok" aria-hidden />
          </div>
        </Card>
      </div>
    </div>
  );
}

export function PayoutVisual() {
  return (
    <Card className="p-6 sm:p-7">
      <div className="flex items-center justify-between">
        <p className="font-semibold">Send to a bank</p>
        <span className="text-xs text-muted">Step 2 of 3</span>
      </div>
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-line p-3.5">
          <p className="text-xs text-muted">Bank</p>
          <p className="mt-1 text-sm font-medium">Zenith Bank</p>
        </div>
        <div className="rounded-2xl border border-line p-3.5">
          <p className="text-xs text-muted">Account</p>
          <p className="mt-1 font-mono text-sm">2087654321</p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2 rounded-2xl bg-ok-soft px-3.5 py-3 text-sm text-ok">
        <CheckCircle2 className="size-4" aria-hidden /> The bank says this account belongs to <b className="font-semibold">TUNDE BAKARE</b>
      </div>
      <div className="mt-5 rounded-2xl bg-canvas p-4">
        <Line label="Naira to the account" value="₦82,500.00" strong />
        <Line label="Our rate" value="₦1,517.09 / $" />
        <Line label="CBN official rate" value="₦1,532.41 / $" />
        <Line label="Gap" value="100 bps" />
        <Line label="Fee" value="0.2719 USDC" />
        <div className="mt-2 border-t border-line pt-2">
          <Line label="Total" value="54.6525 USDC" strong />
        </div>
      </div>
    </Card>
  );
}

const TEAM = [
  { name: "Adaeze Okafor", split: 70, gross: "1,800.00", tag: "70% naira · 30% USDC" },
  { name: "Tunde Bakare", split: 100, gross: "1,250.00", tag: "100% naira" },
  { name: "Support Agent", split: 70, gross: "150.00", tag: "Agent · split set by its owner, Adaeze", agent: true },
];

export function PayrollVisual() {
  return (
    <Card className="p-6 sm:p-7">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-semibold">December payroll</p>
          <p className="text-sm text-muted">3 payees · one signature</p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-warn-soft px-2.5 py-1 text-xs font-medium text-warn">
          <Clock className="size-3.5" aria-hidden /> Quotes hold 09:42
        </span>
      </div>
      <ul className="mt-5 space-y-3">
        {TEAM.map((p) => (
          <li key={p.name} className="rounded-2xl border border-line p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className={cx("grid size-9 place-items-center rounded-full text-xs font-semibold", p.agent ? "bg-ink text-white" : "bg-canvas")}>
                  {p.agent ? <Bot className="size-4" /> : p.name.split(" ").map((w) => w[0]).join("")}
                </div>
                <div>
                  <p className="text-sm font-medium">{p.name}</p>
                  <p className="text-xs text-muted">{p.tag}</p>
                </div>
              </div>
              <p className="tabular text-sm font-semibold">{p.gross} USDC</p>
            </div>
            <div className="mt-3 flex h-1.5 overflow-hidden rounded-full bg-canvas">
              <div className="bg-gradient-brand" style={{ width: `${p.split}%` }} />
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-5 flex items-center justify-between rounded-2xl bg-ink px-4 py-3 text-white">
        <span className="text-sm text-white/70">Total with fees</span>
        <span className="tabular font-semibold">3,216.00 USDC</span>
      </div>
    </Card>
  );
}

export function AgentVisual() {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-2 border-b border-line px-5 py-3.5 text-sm">
        <Bot className="size-4 text-muted" aria-hidden />
        <span className="font-medium">Supplier agent</span>
        <span className="ml-auto rounded-full bg-canvas px-2 py-0.5 font-mono text-[0.7rem] text-muted">MCP · payline</span>
      </div>
      <div className="space-y-3 p-5 text-sm">
        <div className="ml-auto max-w-[85%] rounded-2xl rounded-tr-md bg-ink px-4 py-2.5 text-white">Pay ₦50,000 to Lagos Print Hub for invoice 2041.</div>
        <div className="max-w-[90%] rounded-2xl rounded-tl-md bg-canvas px-4 py-3">
          <p className="font-mono text-[0.72rem] text-muted">resolve_bank_account → quote_naira_payout</p>
          <p className="mt-1">Access Bank says the account is <b>LAGOS PRINT HUB LTD</b>. ₦50,000.00 costs 32.9579 USDC plus a 0.1648 USDC fee.</p>
        </div>
        <div className="max-w-[90%] rounded-2xl rounded-tl-md bg-canvas px-4 py-3">
          <p className="font-mono text-[0.72rem] text-muted">create_payout → 402 Payment Required → paid</p>
          <p className="mt-1">Paid from my own USDC wallet. Status: <span className="font-medium text-ok">paid</span>. Receipt matches the contract.</p>
        </div>
      </div>
      <div className="grid grid-cols-3 border-t border-line text-center text-xs">
        {["Per-payout cap", "24-hour totals", "One payment at a time"].map((t) => (
          <div key={t} className="border-r border-line px-2 py-3 last:border-r-0">
            <ShieldCheck className="mx-auto mb-1 size-4 text-ok" aria-hidden />
            <span className="text-muted">{t}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}

export const ICONS = { Wallet, Building2, Bot, Terminal };

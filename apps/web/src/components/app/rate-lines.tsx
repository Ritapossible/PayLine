import { Row } from "../ui";
import { bps, ngn, rate, usdc } from "@/lib/money";

/** The rate receipt lines, the same on quotes, receipts and payslips. */
export function RateLines({ amountNgn, executedRate, referenceRate, referenceDate, gapBps, feeUsdc, payUsdc, totalUsdc }: {
  amountNgn: string;
  executedRate: string | null;
  referenceRate: string;
  referenceDate: string;
  gapBps: number | null;
  feeUsdc: string;
  payUsdc?: string;
  totalUsdc?: string;
}) {
  return (
    <dl className="divide-y divide-line/70">
      <Row label="Naira to the bank account" strong>
        {ngn(amountNgn)}
      </Row>
      {executedRate && <Row label="Our rate">₦{rate(executedRate)} per $</Row>}
      <Row label={`CBN official rate (${referenceDate})`}>₦{rate(referenceRate)} per $</Row>
      {gapBps !== null && (
        <Row label="Gap to the CBN rate">
          {/* PayLine's signature: the gap to the CBN rate, set in mono wherever a rate is shown. */}
          <span className="font-mono text-teal-ink">{gapBps} bps</span> <span className="text-muted">({bps(gapBps)})</span>
        </Row>
      )}
      {payUsdc && <Row label="USDC for the naira">{usdc(payUsdc, true)}</Row>}
      <Row label="PayLine fee, its own line">{usdc(feeUsdc, true)} USDC</Row>
      {totalUsdc && (
        <Row label="Total USDC" strong>
          {usdc(totalUsdc, true)}
        </Row>
      )}
    </dl>
  );
}

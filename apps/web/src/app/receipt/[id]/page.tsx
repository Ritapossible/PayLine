import type { Metadata } from "next";
import { ReceiptView } from "./receipt-view";

export const metadata: Metadata = { title: "Payout receipt" };

export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ReceiptView id={id} />;
}

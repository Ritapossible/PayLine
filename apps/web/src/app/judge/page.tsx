import type { Metadata } from "next";
import { JudgeClient } from "./judge-client";

export const metadata: Metadata = {
  title: "For judges: PayLine, proven on Stellar testnet",
  description: "One click runs the live checks: five ways to cheat PayLine, each refused, and every proven testnet transaction linked.",
};

export default function JudgePage() {
  return <JudgeClient />;
}

import type { Metadata } from "next";
import { DemoClient } from "./demo-client";

export const metadata: Metadata = { title: "Try PayLine: a demo with no sign-up" };

export default function DemoPage() {
  return <DemoClient />;
}

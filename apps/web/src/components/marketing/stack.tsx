import type { ReactNode } from "react";
import { CircleDollarSign, Wallet } from "lucide-react";

// The Stellar and Model Context Protocol marks are from Simple Icons 16.41.0
// (https://simpleicons.org), released under CC0 1.0. The names and marks belong
// to their owners and are shown here only to say what PayLine is built with.
const STELLAR = "M12.003 1.716c-1.37 0-2.7.27-3.948.78A10.18 10.18 0 0 0 2.66 7.901a10.136 10.136 0 0 0-.797 3.954c0 .258.01.516.027.775a1.942 1.942 0 0 1-1.055 1.88L0 14.934v1.902l2.463-1.26.072-.032v.005l.77-.39.758-.385.066-.039 14.807-7.56 1.666-.847 3.392-1.732V2.694L17.792 5.86 3.744 13.025l-.104.055-.017-.115a8.286 8.286 0 0 1-.071-1.105c0-2.255.88-4.377 2.474-5.977a8.462 8.462 0 0 1 2.71-1.82 8.513 8.513 0 0 1 3.2-.654h.067a8.41 8.41 0 0 1 4.09 1.055l1.628-.83.126-.066a10.11 10.11 0 0 0-5.845-1.853zM24 7.143 5.047 16.808l-1.666.847L0 19.382v1.902l3.282-1.671 2.91-1.485 14.058-7.153.105-.055.016.115c.05.369.072.743.072 1.11 0 2.255-.88 4.383-2.475 5.978a8.461 8.461 0 0 1-2.71 1.82 8.305 8.305 0 0 1-3.2.654h-.06c-1.441 0-2.86-.369-4.102-1.061l-.066.033-1.683.857c.594.418 1.232.776 1.903 1.062a10.11 10.11 0 0 0 3.947.797 10.09 10.09 0 0 0 7.17-2.975 10.136 10.136 0 0 0 2.969-7.18c0-.259-.005-.523-.027-.781a1.942 1.942 0 0 1 1.055-1.88L24 9.044z";
// Nomba's mark (two bars crossing, one of them stepped), redrawn from the logo
// on nomba.com as simple shapes.
const NOMBA = "M1.34 2.29L22.66 16.57L22.66 21.43L1.34 7.43ZM1.34 19.14L12.09 13.43L12.09 18L1.34 24ZM12.09 6L22.66 0L22.66 4.86L12.09 10.29Z";
const MCP = "M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245";

function Mark({ d, className = "size-7" }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`${className} shrink-0`} fill="currentColor" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const ITEMS: { name: string; mark: ReactNode }[] = [
  { name: "Stellar", mark: <Mark d={STELLAR} /> },
  { name: "USDC", mark: <CircleDollarSign className="size-8 shrink-0" strokeWidth={1.6} aria-hidden /> },
  { name: "x402", mark: null },
  { name: "MCP", mark: <Mark d={MCP} /> },
  { name: "Nomba", mark: <Mark d={NOMBA} className="size-6" /> },
  { name: "Freighter", mark: <Wallet className="size-7 shrink-0" strokeWidth={1.6} aria-hidden /> },
];

/** What PayLine is built with: grey marks and names in an even grid. */
export function BuiltWith() {
  return (
    <section aria-label="Built with" className="mx-auto max-w-6xl rounded-[2rem] border border-line/70 bg-[#f8f6f2] px-6 py-8 sm:px-10">
      <ul className="grid grid-cols-2 gap-x-6 gap-y-8 text-ink/65 sm:grid-cols-3 lg:grid-cols-6">
        {ITEMS.map(({ name, mark }) => (
          <li key={name} className="flex h-9 items-center justify-center gap-2.5">
            {mark}
            {name === "x402" ? (
              <span className="font-mono text-[1.7rem] font-medium tracking-tight">x402</span>
            ) : name === "Nomba" ? (
              <span className="text-[1.35rem] font-semibold lowercase tracking-[-0.03em]">nomba</span>
            ) : (
              <span className="text-[1.2rem] font-medium tracking-tight">{name}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

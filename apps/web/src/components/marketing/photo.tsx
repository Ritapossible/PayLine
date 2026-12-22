"use client";

import type { ReactNode } from "react";

/**
 * Photos made for PayLine (generated, see apps/web/PHOTOS.md) are served
 * from apps/web/public/photos/<key>.jpg. Photos from Unsplash, free to use
 * under the Unsplash License (https://unsplash.com/license), load from
 * public/photos when that file was there at build time (next.config.ts lists
 * them), and otherwise from Unsplash's own image CDN, as Unsplash asks.
 * Credits are listed in apps/web/PHOTOS.md.
 */
export const PHOTOS = {
  team: {
    alt: "A business owner in a small Lagos office checking a payout on her laptop, a printed payslip and tea beside her",
    by: "Generated for PayLine",
  },
  phone: {
    alt: "A young man in Ibadan reading a bank alert on his phone, his mother beside him on the couch",
    by: "Generated for PayLine",
  },
  payroll: {
    alt: "A bakery manager in Lagos handing a printed payslip to a baker at closing time",
    by: "Generated for PayLine",
  },
  market: {
    src: "photo-1785094165709-54fef69c2c4d",
    alt: "A busy street market in Lagos seen from above, with colourful umbrellas",
    by: "Fahd Aminu",
    profile: "https://unsplash.com/@fahd_",
  },
  developer: {
    src: "photo-1544813813-2c73bec209ca",
    alt: "A developer smiling at his laptop in an office in Lekki, Lagos",
    by: "David Olubaji",
    profile: "https://unsplash.com/@blakdave",
  },
} as const;

export type PhotoKey = keyof typeof PHOTOS;

/** The photos in public/photos when the site was built. */
const LOCAL = new Set((process.env["NEXT_PUBLIC_LOCAL_PHOTOS"] ?? "").split(",").filter(Boolean));

function url(src: string, width: number): string {
  return `https://images.unsplash.com/${src}?w=${width}&q=78&auto=format&fit=crop`;
}

/**
 * A large rounded photo under a hero, with one product fact under it so the
 * card never covers the people in the photo. Credits live in PHOTOS.md.
 */
export function HeroPhoto({ photo, children, position = "center" }: { photo: PhotoKey; children?: ReactNode; position?: string }) {
  const p = PHOTOS[photo];
  return (
    <figure className="mx-auto max-w-6xl">
      <div className="relative aspect-[4/3] overflow-hidden rounded-[2rem] bg-canvas-deep sm:aspect-[21/9]">
        {!("src" in p) || LOCAL.has(photo) ? (
          <img src={`/photos/${photo}.jpg`} alt={p.alt} decoding="async" className="absolute inset-0 size-full object-cover" style={{ objectPosition: position }} />
        ) : (
          <img
            src={url(p.src, 1800)}
            srcSet={`${url(p.src, 800)} 800w, ${url(p.src, 1400)} 1400w, ${url(p.src, 2200)} 2200w`}
            sizes="(min-width: 1200px) 1152px, 100vw"
            alt={p.alt}
            loading="lazy"
            decoding="async"
            className="absolute inset-0 size-full object-cover"
            style={{ objectPosition: position }}
          />
        )}
      </div>
      {children && <div className="mt-4 sm:mt-5">{children}</div>}
    </figure>
  );
}

/** The white fact card that sits under a photo. */
export function PhotoFact({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="w-full rounded-xl border border-line bg-card px-5 py-4 sm:w-80">
      <p className="text-sm font-medium text-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight">{value}</p>
      <p className="mt-1 text-sm text-muted">{detail}</p>
    </div>
  );
}

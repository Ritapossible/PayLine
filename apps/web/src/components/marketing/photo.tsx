"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

/**
 * Each photo loads from apps/web/public/photos/<key>.jpg when that file is
 * there, and otherwise from Unsplash. Photos from Unsplash, free to use under the Unsplash License
 * (https://unsplash.com/license). Served from Unsplash's own image CDN, as
 * Unsplash asks. Credits are listed in apps/web/PHOTOS.md.
 */
export const PHOTOS = {
  team: {
    src: "photo-1739303987830-ca19742b19bc",
    alt: "Two colleagues in Lagos working side by side on laptops",
    by: "Ninthgrid",
    profile: "https://unsplash.com/@ninthgrid_",
  },
  phone: {
    src: "photo-1739269552505-9263189ce9eb",
    alt: "A woman in Lagos smiling at her phone on a couch",
    by: "Ninthgrid",
    profile: "https://unsplash.com/@ninthgrid_",
  },
  payroll: {
    src: "photo-1739289696461-9459f95797ba",
    alt: "Two colleagues in Lagos looking at a laptop together",
    by: "Ninthgrid",
    profile: "https://unsplash.com/@ninthgrid_",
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

function url(src: string, width: number): string {
  return `https://images.unsplash.com/${src}?w=${width}&q=78&auto=format&fit=crop`;
}

/** A large rounded photo under a hero, with one product fact on top and the credit under it. */
export function HeroPhoto({ photo, children, position = "center" }: { photo: PhotoKey; children?: ReactNode; position?: string }) {
  const p = PHOTOS[photo];
  const [local, setLocal] = useState(true);
  const ref = useRef<HTMLImageElement>(null);
  // An error that fired before hydration never reaches onError, so check once.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setLocal(false);
  }, []);
  return (
    <figure className="mx-auto max-w-6xl">
      <div className="relative aspect-[4/3] overflow-hidden rounded-[2rem] bg-canvas-deep sm:aspect-[21/9]">
        {local ? (
          <img
            ref={ref}
            src={`/photos/${photo}.jpg`}
            alt={p.alt}
            decoding="async"
            onError={() => setLocal(false)}
            className="absolute inset-0 size-full object-cover"
            style={{ objectPosition: position }}
          />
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
        {children && <div className="absolute bottom-4 left-4 right-4 sm:bottom-6 sm:left-6 sm:right-auto">{children}</div>}
      </div>
      <figcaption className="mt-3 text-right text-xs text-muted">
        Photo by{" "}
        <a href={`${p.profile}?utm_source=payline&utm_medium=referral`} className="underline-offset-2 hover:underline">
          {p.by}
        </a>{" "}
        on{" "}
        <a href="https://unsplash.com/?utm_source=payline&utm_medium=referral" className="underline-offset-2 hover:underline">
          Unsplash
        </a>
      </figcaption>
    </figure>
  );
}

/** The white fact card that sits on a photo. */
export function PhotoFact({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="w-full rounded-2xl bg-card/95 px-5 py-4 shadow-[var(--shadow-float)] backdrop-blur-sm sm:w-80">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight">{value}</p>
      <p className="mt-1 text-sm text-muted">{detail}</p>
    </div>
  );
}

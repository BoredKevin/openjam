import { memo, useEffect, useState } from "react";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
  /** When false (start/join screen), renders a clean solid dark background with no gradient. */
  active?: boolean;
  /** When true (rotated landscape / desktop split), blends a soft-edged album art gradient on the left side. */
  landscapeArtBleed?: boolean;
}

interface Palette {
  id: string;
  base: string;
  c1: string;
  c2: string;
  c3: string;
}

const DEFAULT_PALETTE: Palette = {
  id: "default",
  base: "#121826",
  c1: "rgba(59, 130, 246, 0.72)",
  c2: "rgba(139, 92, 246, 0.58)",
  c3: "rgba(16, 185, 129, 0.44)",
};

const CURATED_PALETTES: Palette[] = [
  {
    id: "curated-0",
    base: "#14182a",
    c1: "rgba(59, 130, 246, 0.72)",
    c2: "rgba(147, 51, 234, 0.58)",
    c3: "rgba(219, 39, 119, 0.48)",
  },
  {
    id: "curated-1",
    base: "#0e1f22",
    c1: "rgba(16, 185, 129, 0.68)",
    c2: "rgba(14, 165, 233, 0.58)",
    c3: "rgba(99, 102, 241, 0.48)",
  },
  {
    id: "curated-2",
    base: "#241114",
    c1: "rgba(234, 88, 12, 0.72)",
    c2: "rgba(185, 28, 28, 0.64)",
    c3: "rgba(126, 34, 206, 0.46)",
  },
  {
    id: "curated-3",
    base: "#221024",
    c1: "rgba(219, 39, 119, 0.70)",
    c2: "rgba(79, 70, 229, 0.60)",
    c3: "rgba(20, 184, 166, 0.44)",
  },
  {
    id: "curated-4",
    base: "#241b0b",
    c1: "rgba(202, 138, 4, 0.70)",
    c2: "rgba(180, 83, 9, 0.62)",
    c3: "rgba(120, 53, 15, 0.54)",
  },
];

function hashPalette(seed: string): Palette {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return CURATED_PALETTES[h % CURATED_PALETTES.length];
}

function clampColor(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  if (max < 52) {
    const boost = 52 - max;
    return [r + boost, g + boost, b + boost];
  }
  if (max > 220) {
    const scale = 220 / max;
    return [Math.round(r * scale), Math.round(g * scale), Math.round(b * scale)];
  }
  return [r, g, b];
}

function sampleImagePalette(url: string): Promise<Palette | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const size = 32;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;

        const candidates: { r: number; g: number; b: number; score: number }[] = [];
        for (let y = 3; y < size - 3; y += 5) {
          for (let x = 3; x < size - 3; x += 5) {
            const idx = (y * size + x) * 4;
            const r = data[idx];
            const g = data[idx + 1];
            const b = data[idx + 2];
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const sat = max === 0 ? 0 : (max - min) / max;
            const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
            const lumWeight = 1 - Math.abs(lum - 0.48) * 1.4;
            const score = sat * 2.2 + Math.max(0.1, lumWeight);
            candidates.push({ r, g, b, score });
          }
        }

        candidates.sort((a, b) => b.score - a.score);
        if (candidates.length === 0) {
          resolve(null);
          return;
        }

        const primary = clampColor(candidates[0].r, candidates[0].g, candidates[0].b);
        const secondaryCandidate =
          candidates.find(
            (c) =>
              Math.abs(c.r - primary[0]) +
                Math.abs(c.g - primary[1]) +
                Math.abs(c.b - primary[2]) >
              90
          ) ?? candidates[Math.min(4, candidates.length - 1)];
        const secondary = clampColor(
          secondaryCandidate.r,
          secondaryCandidate.g,
          secondaryCandidate.b
        );
        const tertiaryCandidate =
          candidates[Math.min(Math.floor(candidates.length / 2), candidates.length - 1)];
        const tertiary = clampColor(
          tertiaryCandidate.r,
          tertiaryCandidate.g,
          tertiaryCandidate.b
        );

        const baseR = Math.max(14, Math.round(primary[0] * 0.26));
        const baseG = Math.max(14, Math.round(primary[1] * 0.26));
        const baseB = Math.max(18, Math.round(primary[2] * 0.26));

        resolve({
          id: url,
          base: `rgb(${baseR}, ${baseG}, ${baseB})`,
          c1: `rgba(${primary[0]}, ${primary[1]}, ${primary[2]}, 0.76)`,
          c2: `rgba(${secondary[0]}, ${secondary[1]}, ${secondary[2]}, 0.62)`,
          c3: `rgba(${tertiary[0]}, ${tertiary[1]}, ${tertiary[2]}, 0.52)`,
        });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function buildMeshGradient(p: Palette): string {
  return [
    `radial-gradient(85% 70% at 14% 12%, ${p.c1} 0%, transparent 72%)`,
    `radial-gradient(80% 70% at 88% 34%, ${p.c2} 0%, transparent 74%)`,
    `radial-gradient(85% 65% at 50% 96%, ${p.c3} 0%, transparent 76%)`,
  ].join(", ");
}

export const AmbientBackdrop = memo(function AmbientBackdrop({
  albumArtUrl,
  seed,
  active = true,
  landscapeArtBleed = false,
}: AmbientBackdropProps) {
  // Double-buffered palette layers so radial-gradient crossfades smoothly via opacity
  const [paletteSlots, setPaletteSlots] = useState<[Palette, Palette]>([
    DEFAULT_PALETTE,
    DEFAULT_PALETTE,
  ]);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);

  // Double-buffered album art wash so track switches dissolve smoothly with zero flash
  const [shownArtUrl, setShownArtUrl] = useState<string | null>(albumArtUrl);
  const [prevArtUrl, setPrevArtUrl] = useState<string | null>(null);
  const [incomingLoaded, setIncomingLoaded] = useState(true);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    const applyNextPalette = (next: Palette) => {
      setPaletteSlots((slots) => {
        const current = slots[activeSlot];
        if (
          current.base === next.base &&
          current.c1 === next.c1 &&
          current.c2 === next.c2 &&
          current.c3 === next.c3
        ) {
          return slots;
        }
        const nextSlot: 0 | 1 = activeSlot === 0 ? 1 : 0;
        const updated: [Palette, Palette] =
          nextSlot === 0 ? [next, slots[1]] : [slots[0], next];
        setActiveSlot(nextSlot);
        return updated;
      });
    };

    if (!albumArtUrl) {
      applyNextPalette(seed ? hashPalette(seed) : DEFAULT_PALETTE);
      return;
    }

    sampleImagePalette(albumArtUrl).then((sampled) => {
      if (cancelled) return;
      applyNextPalette(sampled ?? hashPalette(seed || albumArtUrl));
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, albumArtUrl, seed]);

  useEffect(() => {
    if (albumArtUrl === shownArtUrl) return;
    setPrevArtUrl(shownArtUrl);
    setShownArtUrl(albumArtUrl);
    setIncomingLoaded(!albumArtUrl);
  }, [albumArtUrl, shownArtUrl]);

  const currentPalette = paletteSlots[activeSlot];

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden transition-colors duration-1000 ease-in-out"
      style={{ backgroundColor: active ? currentPalette.base : "#101014" }}
    >
      {/* Adaptive gradient + blurred art layers fade in smoothly only when active (inside a room) */}
      <div
        className={`absolute inset-0 transition-opacity duration-1000 ease-in-out ${
          active ? "opacity-100" : "opacity-0"
        }`}
      >
        {/* Previous blurred album art held underneath during crossfade */}
        {prevArtUrl && prevArtUrl !== shownArtUrl && (
          <img
            src={prevArtUrl}
            alt=""
            decoding="async"
            className="absolute inset-0 h-full w-full scale-125 transform-gpu object-cover opacity-90 blur-[72px] saturate-[1.85] brightness-[0.62]"
          />
        )}

        {/* Current blurred album art fading in smoothly */}
        {shownArtUrl && (
          <img
            key={shownArtUrl}
            src={shownArtUrl}
            alt=""
            decoding="async"
            onLoad={() => setIncomingLoaded(true)}
            className={`absolute inset-0 h-full w-full scale-125 transform-gpu object-cover blur-[72px] saturate-[1.85] brightness-[0.62] transition-opacity duration-1000 ease-in-out ${
              incomingLoaded ? "opacity-90" : "opacity-0"
            }`}
          />
        )}

        {/* Double-buffered radial gradient mesh layers for true smooth color transitions */}
        <div
          className={`absolute inset-0 transition-opacity duration-1000 ease-in-out ${
            activeSlot === 0 ? "opacity-100" : "opacity-0"
          }`}
          style={{ backgroundImage: buildMeshGradient(paletteSlots[0]) }}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-1000 ease-in-out ${
            activeSlot === 1 ? "opacity-100" : "opacity-0"
          }`}
          style={{ backgroundImage: buildMeshGradient(paletteSlots[1]) }}
        />

        {/* Rotated / Landscape soft gradient bleed to the album cover on the left side */}
        {landscapeArtBleed && (prevArtUrl || shownArtUrl) && (
          <div
            className="absolute inset-y-0 left-0 w-[56%]"
            style={{
              WebkitMaskImage:
                "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
              maskImage:
                "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
            }}
          >
            {prevArtUrl && prevArtUrl !== shownArtUrl && (
              <img
                src={prevArtUrl}
                alt=""
                decoding="async"
                className="absolute inset-0 h-full w-full scale-105 object-cover opacity-55 blur-[2px] saturate-125"
              />
            )}
            {shownArtUrl && (
              <img
                key={`bleed-${shownArtUrl}`}
                src={shownArtUrl}
                alt=""
                decoding="async"
                className={`absolute inset-0 h-full w-full scale-105 object-cover blur-[2px] saturate-125 transition-opacity duration-1000 ease-in-out ${
                  incomingLoaded ? "opacity-55" : "opacity-0"
                }`}
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-black/35" />
          </div>
        )}

        {/* Gentle readability scrim so white typography & lyrics stay crisp on bright covers */}
        <div className="absolute inset-0 bg-gradient-to-b from-black/15 via-black/25 to-black/55" />
      </div>
    </div>
  );
});

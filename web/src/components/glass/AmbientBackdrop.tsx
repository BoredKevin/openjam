import { memo, useEffect, useState } from "react";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
  /** When true (rotated landscape / desktop split), blends a soft-edged album art gradient on the left side. */
  landscapeArtBleed?: boolean;
}

interface Palette {
  base: string;
  c1: string;
  c2: string;
  c3: string;
}

const DEFAULT_PALETTE: Palette = {
  base: "#121826",
  c1: "rgba(59, 130, 246, 0.72)",
  c2: "rgba(139, 92, 246, 0.58)",
  c3: "rgba(16, 185, 129, 0.44)",
};

const CURATED_PALETTES: Palette[] = [
  {
    base: "#14182a",
    c1: "rgba(59, 130, 246, 0.72)",
    c2: "rgba(147, 51, 234, 0.58)",
    c3: "rgba(219, 39, 119, 0.48)",
  },
  {
    base: "#0e1f22",
    c1: "rgba(16, 185, 129, 0.68)",
    c2: "rgba(14, 165, 233, 0.58)",
    c3: "rgba(99, 102, 241, 0.48)",
  },
  {
    base: "#241114",
    c1: "rgba(234, 88, 12, 0.72)",
    c2: "rgba(185, 28, 28, 0.64)",
    c3: "rgba(126, 34, 206, 0.46)",
  },
  {
    base: "#221024",
    c1: "rgba(219, 39, 119, 0.70)",
    c2: "rgba(79, 70, 229, 0.60)",
    c3: "rgba(20, 184, 166, 0.44)",
  },
  {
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
            // Prefer vivid, mid-luminance colors over pure black or pure white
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

export const AmbientBackdrop = memo(function AmbientBackdrop({
  albumArtUrl,
  seed,
  landscapeArtBleed = false,
}: AmbientBackdropProps) {
  const [palette, setPalette] = useState<Palette>(DEFAULT_PALETTE);
  const [artLoaded, setArtLoaded] = useState(false);

  useEffect(() => {
    setArtLoaded(false);
    let cancelled = false;
    if (!albumArtUrl) {
      setPalette(seed ? hashPalette(seed) : DEFAULT_PALETTE);
      return;
    }
    sampleImagePalette(albumArtUrl).then((sampled) => {
      if (cancelled) return;
      if (sampled) {
        setPalette(sampled);
      } else {
        setPalette(hashPalette(seed || albumArtUrl));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [albumArtUrl, seed]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden transition-colors duration-700"
      style={{ backgroundColor: palette.base }}
    >
      {/* Full-bleed blurred album art wash — works even without CORS */}
      {albumArtUrl && (
        <img
          key={albumArtUrl}
          src={albumArtUrl}
          alt=""
          decoding="async"
          onLoad={() => setArtLoaded(true)}
          className={`absolute inset-0 h-full w-full scale-125 transform-gpu object-cover blur-[72px] saturate-[1.85] brightness-[0.62] transition-opacity duration-700 ${
            artLoaded ? "opacity-90" : "opacity-0"
          }`}
        />
      )}

      {/* Adaptive vibrant radial gradient mesh sampled from the album cover */}
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          backgroundImage: [
            `radial-gradient(85% 70% at 14% 12%, ${palette.c1} 0%, transparent 72%)`,
            `radial-gradient(80% 70% at 88% 34%, ${palette.c2} 0%, transparent 74%)`,
            `radial-gradient(85% 65% at 50% 96%, ${palette.c3} 0%, transparent 76%)`,
          ].join(", "),
        }}
      />

      {/* Rotated / Landscape soft gradient bleed to the album cover on the left side */}
      {landscapeArtBleed && albumArtUrl && (
        <div
          className={`absolute inset-y-0 left-0 w-[56%] transition-opacity duration-700 ${
            artLoaded ? "opacity-100" : "opacity-0"
          }`}
          style={{
            WebkitMaskImage:
              "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
            maskImage:
              "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
          }}
        >
          <img
            src={albumArtUrl}
            alt=""
            decoding="async"
            className="h-full w-full scale-105 object-cover opacity-55 blur-[2px] saturate-125"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-black/35" />
        </div>
      )}

      {/* Gentle readability scrim so white typography & lyrics stay crisp on bright covers */}
      <div className="absolute inset-0 bg-gradient-to-b from-black/15 via-black/25 to-black/55" />
    </div>
  );
});

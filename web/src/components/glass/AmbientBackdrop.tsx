import { memo, useEffect, useState } from "react";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
}

const DEFAULT_PALETTE: [string, string, string] = [
  "rgba(56, 118, 224, 0.58)",
  "rgba(124, 77, 224, 0.48)",
  "rgba(16, 152, 129, 0.36)",
];

const CURATED_PALETTES: [string, string, string][] = [
  ["rgba(59, 130, 246, 0.58)", "rgba(147, 51, 234, 0.48)", "rgba(219, 39, 119, 0.38)"],
  ["rgba(16, 185, 129, 0.54)", "rgba(14, 165, 233, 0.48)", "rgba(99, 102, 241, 0.40)"],
  ["rgba(234, 88, 12, 0.56)", "rgba(185, 28, 28, 0.48)", "rgba(126, 34, 206, 0.38)"],
  ["rgba(219, 39, 119, 0.54)", "rgba(79, 70, 229, 0.48)", "rgba(20, 184, 166, 0.36)"],
  ["rgba(202, 138, 4, 0.54)", "rgba(180, 83, 9, 0.48)", "rgba(120, 53, 15, 0.42)"],
];

function hashPalette(seed: string): [string, string, string] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return CURATED_PALETTES[h % CURATED_PALETTES.length];
}

function liftColor(r: number, g: number, b: number): [number, number, number] {
  // Keep very dark covers from turning pure black, and cap overly bright covers so white text stays legible
  const max = Math.max(r, g, b);
  if (max < 48) {
    const boost = 48 - max;
    return [r + boost, g + boost, b + boost];
  }
  if (max > 210) {
    const scale = 210 / max;
    return [Math.round(r * scale), Math.round(g * scale), Math.round(b * scale)];
  }
  return [r, g, b];
}

function sampleImagePalette(url: string): Promise<[string, string, string] | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, 24, 24);
        const pick = (x: number, y: number, alpha: number) => {
          const d = ctx.getImageData(x, y, 1, 1).data;
          const [r, g, b] = liftColor(d[0], d[1], d[2]);
          return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        };
        resolve([pick(5, 5, 0.78), pick(18, 10, 0.64), pick(12, 19, 0.56)]);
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
}: AmbientBackdropProps) {
  const [colors, setColors] = useState<[string, string, string]>(DEFAULT_PALETTE);
  const [artLoaded, setArtLoaded] = useState(false);

  useEffect(() => {
    setArtLoaded(false);
    let cancelled = false;
    if (!albumArtUrl) {
      setColors(seed ? hashPalette(seed) : DEFAULT_PALETTE);
      return;
    }
    sampleImagePalette(albumArtUrl).then((sampled) => {
      if (cancelled) return;
      if (sampled) {
        setColors(sampled);
      } else {
        setColors(hashPalette(seed || albumArtUrl));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [albumArtUrl, seed]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-[#101014]"
    >
      {/* Full-bleed blurred album art wash (Apple Music style) */}
      {albumArtUrl && (
        <img
          key={albumArtUrl}
          src={albumArtUrl}
          alt=""
          decoding="async"
          onLoad={() => setArtLoaded(true)}
          className={`absolute inset-0 h-full w-full scale-125 transform-gpu object-cover blur-3xl saturate-150 brightness-[0.68] transition-opacity duration-700 ${
            artLoaded ? "opacity-75" : "opacity-0"
          }`}
        />
      )}

      {/* Layered palette radial gradients for rich Apple Music depth */}
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          backgroundImage: [
            `radial-gradient(80% 65% at 15% 8%, ${colors[0]} 0%, transparent 72%)`,
            `radial-gradient(75% 65% at 88% 36%, ${colors[1]} 0%, transparent 72%)`,
            `radial-gradient(85% 60% at 48% 96%, ${colors[2]} 0%, transparent 76%)`,
          ].join(", "),
        }}
      />

      {/* Gentle readability scrim so white typography & lyrics stay crisp on bright covers */}
      <div className="absolute inset-0 bg-gradient-to-b from-black/20 via-black/30 to-black/55" />
    </div>
  );
});

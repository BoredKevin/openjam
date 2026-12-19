import { memo, useEffect, useState } from "react";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
}

const DEFAULT_PALETTE: [string, string, string] = [
  "rgba(56, 130, 246, 0.38)",
  "rgba(139, 92, 246, 0.32)",
  "rgba(16, 185, 129, 0.22)",
];

const CURATED_PALETTES: [string, string, string][] = [
  ["rgba(59, 130, 246, 0.40)", "rgba(168, 85, 247, 0.32)", "rgba(236, 72, 153, 0.24)"],
  ["rgba(16, 185, 129, 0.36)", "rgba(14, 165, 233, 0.32)", "rgba(99, 102, 241, 0.26)"],
  ["rgba(249, 115, 22, 0.36)", "rgba(239, 68, 68, 0.30)", "rgba(168, 85, 247, 0.24)"],
  ["rgba(236, 72, 153, 0.36)", "rgba(99, 102, 241, 0.34)", "rgba(45, 212, 191, 0.22)"],
  ["rgba(245, 158, 11, 0.34)", "rgba(236, 72, 153, 0.30)", "rgba(59, 130, 246, 0.26)"],
];

function hashPalette(seed: string): [string, string, string] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return CURATED_PALETTES[h % CURATED_PALETTES.length];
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
          return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${alpha})`;
        };
        resolve([pick(5, 5, 0.44), pick(18, 10, 0.38), pick(12, 19, 0.30)]);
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
      className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-[#07080C]"
    >
      {/* Pure CSS radial gradients avoid heavy GPU blur passes while staying smooth */}
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          backgroundImage: [
            `radial-gradient(60% 55% at 12% 10%, ${colors[0]} 0%, transparent 72%)`,
            `radial-gradient(55% 55% at 88% 35%, ${colors[1]} 0%, transparent 72%)`,
            `radial-gradient(60% 50% at 48% 92%, ${colors[2]} 0%, transparent 74%)`,
          ].join(", "),
        }}
      />

      {albumArtUrl && (
        <img
          key={albumArtUrl}
          src={albumArtUrl}
          alt=""
          decoding="async"
          onLoad={() => setArtLoaded(true)}
          className={`absolute inset-0 h-full w-full scale-110 transform-gpu object-cover blur-3xl saturate-125 transition-opacity duration-700 ${
            artLoaded ? "opacity-[0.18]" : "opacity-0"
          }`}
        />
      )}

      <div className="absolute inset-0 bg-gradient-to-b from-black/25 via-black/40 to-black/75" />
    </div>
  );
});

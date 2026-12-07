import { useEffect, useState } from "react";
import { motion } from "framer-motion";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
}

const DEFAULT_PALETTE: [string, string, string] = [
  "rgba(56, 130, 246, 0.42)",
  "rgba(139, 92, 246, 0.36)",
  "rgba(16, 185, 129, 0.25)",
];

const CURATED_PALETTES: [string, string, string][] = [
  ["rgba(59, 130, 246, 0.44)", "rgba(168, 85, 247, 0.36)", "rgba(236, 72, 153, 0.28)"],
  ["rgba(16, 185, 129, 0.40)", "rgba(14, 165, 233, 0.36)", "rgba(99, 102, 241, 0.30)"],
  ["rgba(249, 115, 22, 0.40)", "rgba(239, 68, 68, 0.34)", "rgba(168, 85, 247, 0.28)"],
  ["rgba(236, 72, 153, 0.40)", "rgba(99, 102, 241, 0.38)", "rgba(45, 212, 191, 0.26)"],
  ["rgba(245, 158, 11, 0.38)", "rgba(236, 72, 153, 0.34)", "rgba(59, 130, 246, 0.30)"],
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
        resolve([pick(5, 5, 0.48), pick(18, 10, 0.42), pick(12, 19, 0.34)]);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export function AmbientBackdrop({ albumArtUrl, seed }: AmbientBackdropProps) {
  const [colors, setColors] = useState<[string, string, string]>(DEFAULT_PALETTE);

  useEffect(() => {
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
      {albumArtUrl && (
        <motion.img
          key={albumArtUrl}
          src={albumArtUrl}
          alt=""
          initial={{ opacity: 0 }}
          animate={{ opacity: 0.24 }}
          transition={{ duration: 1.2, ease: "easeOut" }}
          className="absolute inset-0 h-full w-full scale-125 object-cover blur-[110px] saturate-150"
        />
      )}

      <motion.div
        animate={{ backgroundColor: colors[0] }}
        transition={{ duration: 1.4, ease: "easeInOut" }}
        className="absolute -left-24 -top-24 h-[460px] w-[460px] rounded-full blur-[120px]"
      />
      <motion.div
        animate={{ backgroundColor: colors[1] }}
        transition={{ duration: 1.4, ease: "easeInOut" }}
        className="absolute -right-24 top-1/4 h-[420px] w-[420px] rounded-full blur-[130px]"
      />
      <motion.div
        animate={{ backgroundColor: colors[2] }}
        transition={{ duration: 1.4, ease: "easeInOut" }}
        className="absolute -bottom-28 left-1/3 h-[440px] w-[440px] rounded-full blur-[130px]"
      />

      <div className="absolute inset-0 bg-gradient-to-b from-black/30 via-black/40 to-black/75" />
    </div>
  );
}

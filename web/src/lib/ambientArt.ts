export interface Palette {
  id: string;
  base: string;
  c1: string;
  c2: string;
  c3: string;
}

export interface ProcessedArtwork {
  palette: Palette | null;
  ambientDataUrl: string | null;
  landscapeDataUrl: string | null;
}

export const DEFAULT_PALETTE: Palette = {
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

const ARTWORK_CACHE_LIMIT = 16;
const artworkCache = new Map<string, ProcessedArtwork>();

export function hashPalette(seed: string): Palette {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return CURATED_PALETTES[h % CURATED_PALETTES.length];
}

export function buildMeshGradient(p: Palette): string {
  return [
    `radial-gradient(85% 70% at 14% 12%, ${p.c1} 0%, transparent 72%)`,
    `radial-gradient(80% 70% at 88% 34%, ${p.c2} 0%, transparent 74%)`,
    `radial-gradient(85% 65% at 50% 96%, ${p.c3} 0%, transparent 76%)`,
  ].join(", ");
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

/**
 * Generates a pre-blurred tiny bitmap using a 2-pass downscale -> upscale step
 * (works consistently across Chrome, Firefox, and iOS Safari without live CSS blur).
 */
function renderPreBlurredDataUrl(
  img: HTMLImageElement,
  downSize: number,
  outSize: number,
  filter?: string
): string | null {
  try {
    const small = document.createElement("canvas");
    small.width = downSize;
    small.height = downSize;
    const sCtx = small.getContext("2d");
    if (!sCtx) return null;
    sCtx.imageSmoothingEnabled = true;
    sCtx.imageSmoothingQuality = "high";
    sCtx.drawImage(img, 0, 0, downSize, downSize);

    const out = document.createElement("canvas");
    out.width = outSize;
    out.height = outSize;
    const oCtx = out.getContext("2d");
    if (!oCtx) return null;
    oCtx.imageSmoothingEnabled = true;
    oCtx.imageSmoothingQuality = "high";
    if (filter && "filter" in oCtx) {
      oCtx.filter = filter;
    }
    oCtx.drawImage(small, 0, 0, outSize, outSize);
    return out.toDataURL("image/jpeg", 0.84);
  } catch {
    return null;
  }
}

function extractPalette(img: HTMLImageElement, url: string): Palette | null {
  try {
    const size = 32;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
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
    if (candidates.length === 0) return null;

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

    return {
      id: url,
      base: `rgb(${baseR}, ${baseG}, ${baseB})`,
      c1: `rgba(${primary[0]}, ${primary[1]}, ${primary[2]}, 0.76)`,
      c2: `rgba(${secondary[0]}, ${secondary[1]}, ${secondary[2]}, 0.62)`,
      c3: `rgba(${tertiary[0]}, ${tertiary[1]}, ${tertiary[2]}, 0.52)`,
    };
  } catch {
    return null;
  }
}

/**
 * Loads an album cover once and produces both its adaptive color palette and
 * pre-blurred bitmaps (cached in-memory so rewinding tracks costs zero GPU/CPU).
 */
export function processAlbumArtwork(url: string): Promise<ProcessedArtwork> {
  const cached = artworkCache.get(url);
  if (cached) {
    return Promise.resolve(cached);
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const result: ProcessedArtwork = {
        palette: extractPalette(img, url),
        ambientDataUrl: renderPreBlurredDataUrl(
          img,
          12,
          64,
          "blur(4px) saturate(1.85) brightness(0.62)"
        ),
        landscapeDataUrl: renderPreBlurredDataUrl(
          img,
          28,
          128,
          "blur(3px) saturate(1.25)"
        ),
      };
      if (artworkCache.size >= ARTWORK_CACHE_LIMIT) {
        const oldestKey = artworkCache.keys().next().value;
        if (oldestKey !== undefined) {
          artworkCache.delete(oldestKey);
        }
      }
      artworkCache.set(url, result);
      resolve(result);
    };
    img.onerror = () =>
      resolve({ palette: null, ambientDataUrl: null, landscapeDataUrl: null });
    img.src = url;
  });
}

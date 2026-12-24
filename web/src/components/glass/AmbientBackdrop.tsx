import { memo, useEffect, useState } from "react";
import {
  buildMeshGradient,
  DEFAULT_PALETTE,
  hashPalette,
  processAlbumArtwork,
  type Palette,
} from "../../lib/ambientArt";

interface AmbientBackdropProps {
  albumArtUrl: string | null;
  seed?: string | null;
  /** When false (start/join screen), renders a clean solid dark background with no gradient. */
  active?: boolean;
  /** When true (rotated landscape / desktop split), blends a soft-edged album art gradient on the left side. */
  landscapeArtBleed?: boolean;
}

interface ActiveArtState {
  sourceUrl: string;
  ambientSrc: string;
  landscapeSrc: string;
  /** True only when CORS blocked canvas pre-blurring and we must fall back to CSS blur. */
  useCssFallback: boolean;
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
  const [artState, setArtState] = useState<ActiveArtState | null>(null);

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
      setArtState(null);
      applyNextPalette(seed ? hashPalette(seed) : DEFAULT_PALETTE);
      return;
    }

    // Immediately clear previous song's artwork so old art never mixes with the new song
    setArtState((prev) => (prev?.sourceUrl === albumArtUrl ? prev : null));

    void processAlbumArtwork(albumArtUrl).then((processed) => {
      if (cancelled) return;
      applyNextPalette(processed.palette ?? hashPalette(seed || albumArtUrl));
      const hasPreBlurred = Boolean(processed.ambientDataUrl && processed.landscapeDataUrl);
      setArtState({
        sourceUrl: albumArtUrl,
        ambientSrc: processed.ambientDataUrl ?? albumArtUrl,
        landscapeSrc: processed.landscapeDataUrl ?? albumArtUrl,
        useCssFallback: !hasPreBlurred,
      });
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, albumArtUrl, seed]);

  const currentPalette = paletteSlots[activeSlot];

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden transition-colors duration-700 ease-in-out"
      style={{ backgroundColor: active ? currentPalette.base : "#101014" }}
    >
      <div
        className={`absolute inset-0 transition-opacity duration-700 ease-in-out ${
          active ? "opacity-100" : "opacity-0"
        }`}
      >
        {/* Pre-blurred full-screen ambient artwork (zero live GPU blur unless CORS fallback) */}
        {artState && (
          <img
            key={artState.sourceUrl}
            src={artState.ambientSrc}
            alt=""
            decoding="async"
            className={
              artState.useCssFallback
                ? "absolute inset-0 h-full w-full scale-125 transform-gpu object-cover opacity-90 blur-[72px] saturate-[1.85] brightness-[0.62]"
                : "absolute inset-0 h-full w-full scale-110 object-cover opacity-90"
            }
          />
        )}

        {/* Double-buffered radial gradient mesh layers for smooth color transitions */}
        <div
          className={`absolute inset-0 transition-opacity duration-700 ease-in-out ${
            activeSlot === 0 ? "opacity-100" : "opacity-0"
          }`}
          style={{ backgroundImage: buildMeshGradient(paletteSlots[0]) }}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-700 ease-in-out ${
            activeSlot === 1 ? "opacity-100" : "opacity-0"
          }`}
          style={{ backgroundImage: buildMeshGradient(paletteSlots[1]) }}
        />

        {/* Landscape soft gradient bleed on the left side (pre-blurred, zero old-art bleed) */}
        {landscapeArtBleed && artState && (
          <div
            className="absolute inset-y-0 left-0 w-[56%]"
            style={{
              WebkitMaskImage:
                "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
              maskImage:
                "linear-gradient(to right, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0.72) 48%, rgba(0,0,0,0.22) 78%, transparent 100%)",
            }}
          >
            <img
              key={`bleed-${artState.sourceUrl}`}
              src={artState.landscapeSrc}
              alt=""
              decoding="async"
              className={
                artState.useCssFallback
                  ? "absolute inset-0 h-full w-full scale-110 transform-gpu object-cover opacity-55 blur-[24px] saturate-125"
                  : "absolute inset-0 h-full w-full scale-105 object-cover opacity-55"
              }
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-black/35" />
          </div>
        )}

        {/* Gentle readability scrim so white typography & lyrics stay crisp on bright covers */}
        <div className="absolute inset-0 bg-gradient-to-b from-black/15 via-black/25 to-black/55" />
      </div>
    </div>
  );
});

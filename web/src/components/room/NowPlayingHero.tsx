import { memo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Clock, Minus, Music2, Plus, RotateCcw } from "lucide-react";
import { useT } from "../../i18n";
import type { NowPlaying } from "../../types/openjam";
import { MarqueeText } from "../glass/MarqueeText";

export interface LyricsOffsetProps {
  offsetMs: number;
  minMs: number;
  maxMs: number;
  stepMs: number;
  onAdjust: (deltaMs: number) => void;
  onReset: () => void;
}

/**
 * Compact timing offset pill rendered next to the track title when Lyrics is active.
 * Expands and fades smoothly from right to left.
 */
const LyricsOffsetControl = memo(function LyricsOffsetControl({
  offsetMs,
  minMs,
  maxMs,
  stepMs,
  onAdjust,
  onReset,
}: LyricsOffsetProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const label = `${offsetMs >= 0 ? "+" : ""}${(offsetMs / 1000).toFixed(1)}s`;

  return (
    <div
      className="flex shrink-0 items-center justify-end"
      onClick={(e) => e.stopPropagation()}
    >
      <AnimatePresence mode="wait" initial={false}>
        {open ? (
          <motion.div
            key="offset-expanded"
            initial={{ opacity: 0, x: 18 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 18 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="flex items-center gap-0.5 rounded-full bg-white/[0.18] px-1.5 py-1 text-xs text-white shadow-sm backdrop-blur-md"
            title={t("lyricsOffsetHint")}
          >
            <button
              type="button"
              onClick={() => onAdjust(-stepMs)}
              disabled={offsetMs <= minMs}
              className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/20 disabled:opacity-35"
              aria-label={t("lyricsOffsetEarlier")}
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onReset}
              className="tabular-nums flex items-center gap-1 rounded-full px-1.5 py-0.5 font-semibold text-white transition hover:bg-white/15"
              title={t("lyricsOffsetReset")}
            >
              <span>{label}</span>
              {offsetMs !== 0 && <RotateCcw className="h-3 w-3 text-white/75" />}
            </button>
            <button
              type="button"
              onClick={() => onAdjust(stepMs)}
              disabled={offsetMs >= maxMs}
              className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/20 disabled:opacity-35"
              aria-label={t("lyricsOffsetLater")}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex h-6 w-6 items-center justify-center rounded-full text-white/70 transition hover:bg-white/20 hover:text-white"
              aria-label={t("close")}
            >
              <Clock className="h-3.5 w-3.5" />
            </button>
          </motion.div>
        ) : (
          <motion.button
            key="offset-collapsed"
            type="button"
            initial={{ opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 14 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            onClick={() => setOpen(true)}
            aria-label={t("lyricsOffsetToggle")}
            title={t("lyricsOffsetHint")}
            className={`flex h-9 items-center justify-center gap-1.5 rounded-full bg-white/[0.16] text-xs font-semibold text-white/90 backdrop-blur-md transition hover:bg-white/[0.26] hover:text-white active:scale-95 ${
              offsetMs !== 0 ? "px-3 tabular-nums" : "w-9"
            }`}
          >
            <Clock className="h-4 w-4 shrink-0" />
            {offsetMs !== 0 && <span>{label}</span>}
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
});

interface NowPlayingArtworkProps {
  nowPlaying: NowPlaying;
  compact?: boolean;
  /** When true (short mobile landscape), hides the square album art card so controls fit cleanly. */
  hideArtwork?: boolean;
  lyricsOffset?: LyricsOffsetProps | null;
}

/**
 * Full-bleed Apple Music artwork + marquee-scrolling track title/artist.
 * When Lyrics is active alongside artwork (landscape/desktop), fades the timing
 * offset control right next to the title from right to left.
 */
export const NowPlayingArtwork = memo(function NowPlayingArtwork({
  nowPlaying,
  compact = false,
  hideArtwork = false,
  lyricsOffset = null,
}: NowPlayingArtworkProps) {
  const { t } = useT();
  const hasTrack = Boolean(nowPlaying.trackUri);
  const titleText = hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying");
  const artistText = hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint");

  return (
    <div className="flex w-full flex-col items-center">
      {/* Album Art with Apple Music play/pause scale spring (hidden on short mobile landscape) */}
      {!hideArtwork && (
        <motion.div
          animate={{ scale: hasTrack && nowPlaying.isPlaying ? 1 : 0.92 }}
          transition={{ type: "spring", stiffness: 260, damping: 26 }}
          className={`relative aspect-square overflow-hidden rounded-2xl bg-white/[0.08] shadow-[0_24px_60px_rgba(0,0,0,0.45)] ${
            compact
              ? "h-[clamp(108px,34dvh,180px)] w-[clamp(108px,34dvh,180px)]"
              : "w-full max-w-[min(88vw,380px,44dvh)]"
          }`}
        >
          {nowPlaying.albumArtUrl ? (
            <img
              src={nowPlaying.albumArtUrl}
              alt={nowPlaying.title || t("nowPlaying")}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Music2 className={compact ? "h-10 w-10 text-white/30" : "h-16 w-16 text-white/30"} />
            </div>
          )}
        </motion.div>
      )}

      {/* Marquee Track Title/Artist + Optional Lyrics Offset Pill */}
      <div
        className={`flex w-full items-center justify-between gap-3 ${
          hideArtwork ? "mt-0" : compact ? "mt-3" : "mt-5"
        }`}
      >
        <div className="min-w-0 flex-1 text-left">
          <MarqueeText
            text={titleText}
            className={`font-bold tracking-tight text-white ${
              compact ? "text-base sm:text-lg" : "text-2xl sm:text-[26px]"
            }`}
          />
          <MarqueeText
            text={artistText}
            className={`font-medium text-white/75 ${
              compact ? "text-xs sm:text-sm" : "mt-0.5 text-base sm:text-lg"
            }`}
          />
        </div>

        <AnimatePresence initial={false}>
          {lyricsOffset && (
            <motion.div
              key="artwork-lyrics-offset"
              initial={{ opacity: 0, x: 16 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 16 }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              className="shrink-0"
            >
              <LyricsOffsetControl {...lyricsOffset} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
});

interface MiniPlayerHeaderProps {
  nowPlaying: NowPlaying;
  onReturnToArtwork: () => void;
  lyricsOffset?: LyricsOffsetProps | null;
}

/**
 * Compact Apple Music top mini-player header used in portrait Lyrics & Queue views.
 * Uses marquee scrolling for long titles/artists and fades in the lyric offset pill
 * from right to left when on the Lyrics page.
 */
export const MiniPlayerHeader = memo(function MiniPlayerHeader({
  nowPlaying,
  onReturnToArtwork,
  lyricsOffset = null,
}: MiniPlayerHeaderProps) {
  const { t } = useT();
  const hasTrack = Boolean(nowPlaying.trackUri);
  const titleText = hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying");
  const artistText = hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint");

  return (
    <div className="flex w-full shrink-0 items-center justify-between gap-3 pb-3">
      <button
        type="button"
        onClick={onReturnToArtwork}
        className="group flex min-w-0 flex-1 items-center gap-3.5 text-left"
        title={t("nowPlaying")}
      >
        <div className="h-[52px] w-[52px] shrink-0 overflow-hidden rounded-xl bg-white/10 shadow-md transition group-hover:scale-[1.03]">
          {nowPlaying.albumArtUrl ? (
            <img
              src={nowPlaying.albumArtUrl}
              alt={nowPlaying.title || t("nowPlaying")}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Music2 className="h-5 w-5 text-white/35" />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <MarqueeText
            text={titleText}
            className="text-base font-bold leading-snug text-white"
          />
          <MarqueeText
            text={artistText}
            className="text-sm font-medium text-white/75"
          />
        </div>
      </button>

      <AnimatePresence initial={false}>
        {lyricsOffset && (
          <motion.div
            key="mini-lyrics-offset"
            initial={{ opacity: 0, x: 18 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 18 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="shrink-0"
          >
            <LyricsOffsetControl {...lyricsOffset} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

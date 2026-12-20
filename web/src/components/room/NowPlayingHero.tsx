import { memo } from "react";
import { motion } from "framer-motion";
import { LogOut, Music2, QrCode } from "lucide-react";
import { useT } from "../../i18n";
import type { NowPlaying } from "../../types/openjam";

interface TrackHeaderActionsProps {
  onOpenQr: () => void;
  onLeave: () => void;
  size?: "sm" | "md";
}

function TrackHeaderActions({
  onOpenQr,
  onLeave,
  size = "md",
}: TrackHeaderActionsProps) {
  const { t } = useT();
  const dim = size === "sm" ? "h-9 w-9" : "h-10 w-10";
  const iconDim = size === "sm" ? "h-4 w-4" : "h-[18px] w-[18px]";

  return (
    <div className="flex shrink-0 items-center gap-2.5">
      <button
        type="button"
        onClick={onOpenQr}
        aria-label={t("shareRoom")}
        title={t("shareRoom")}
        className={`flex ${dim} items-center justify-center rounded-full bg-white/[0.16] text-white/90 backdrop-blur-md transition hover:bg-white/[0.26] hover:text-white active:scale-95`}
      >
        <QrCode className={iconDim} />
      </button>
      <button
        type="button"
        onClick={onLeave}
        aria-label={t("leaveRoom")}
        title={t("leaveRoom")}
        className={`flex ${dim} items-center justify-center rounded-full bg-white/[0.16] text-white/90 backdrop-blur-md transition hover:bg-red-500/35 hover:text-white active:scale-95`}
      >
        <LogOut className={iconDim} />
      </button>
    </div>
  );
}

interface NowPlayingArtworkProps {
  nowPlaying: NowPlaying;
  compact?: boolean;
  onOpenQr: () => void;
  onLeave: () => void;
}

/**
 * Full-bleed Apple Music artwork + left-aligned track title/artist + QR & Exit buttons.
 * Scaled generously for mobile readability while adapting smoothly to compact landscape heights.
 */
export const NowPlayingArtwork = memo(function NowPlayingArtwork({
  nowPlaying,
  compact = false,
  onOpenQr,
  onLeave,
}: NowPlayingArtworkProps) {
  const { t } = useT();
  const hasTrack = Boolean(nowPlaying.trackUri);

  return (
    <div className="flex w-full flex-col items-center">
      {/* Album Art with Apple Music play/pause scale spring */}
      <motion.div
        animate={{ scale: hasTrack && nowPlaying.isPlaying ? 1 : 0.92 }}
        transition={{ type: "spring", stiffness: 260, damping: 26 }}
        className={`relative aspect-square overflow-hidden rounded-2xl bg-white/[0.08] shadow-[0_24px_60px_rgba(0,0,0,0.45)] ${
          compact
            ? "h-[clamp(108px,35dvh,185px)] w-[clamp(108px,35dvh,185px)]"
            : "w-full max-w-[min(88vw,380px,46dvh)]"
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

      {/* Track Title/Artist on Left + QR & Exit Buttons on Right */}
      <div className={`flex w-full items-center justify-between gap-3 ${compact ? "mt-3" : "mt-6"}`}>
        <div className="min-w-0 flex-1 text-left">
          <h2
            className={`truncate font-bold tracking-tight text-white ${
              compact ? "text-base sm:text-lg" : "text-2xl sm:text-[26px]"
            }`}
          >
            {hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying")}
          </h2>
          <p
            className={`truncate font-medium text-white/75 ${
              compact ? "text-xs sm:text-sm" : "mt-0.5 text-base sm:text-lg"
            }`}
          >
            {hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint")}
          </p>
        </div>

        <TrackHeaderActions
          onOpenQr={onOpenQr}
          onLeave={onLeave}
          size={compact ? "sm" : "md"}
        />
      </div>
    </div>
  );
});

interface MiniPlayerHeaderProps {
  nowPlaying: NowPlaying;
  onReturnToArtwork: () => void;
  onOpenQr: () => void;
  onLeave: () => void;
}

/**
 * Compact Apple Music top mini-player header used in portrait Lyrics & Queue views.
 * Sized for clear mobile readability with QR Code and Exit buttons on the right.
 */
export const MiniPlayerHeader = memo(function MiniPlayerHeader({
  nowPlaying,
  onReturnToArtwork,
  onOpenQr,
  onLeave,
}: MiniPlayerHeaderProps) {
  const { t } = useT();
  const hasTrack = Boolean(nowPlaying.trackUri);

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
          <p className="truncate text-base font-bold leading-snug text-white">
            {hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying")}
          </p>
          <p className="truncate text-sm font-medium text-white/75">
            {hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint")}
          </p>
        </div>
      </button>

      <TrackHeaderActions onOpenQr={onOpenQr} onLeave={onLeave} size="md" />
    </div>
  );
});

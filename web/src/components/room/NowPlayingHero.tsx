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
  const dim = size === "sm" ? "h-8 w-8" : "h-9 w-9";
  const iconDim = size === "sm" ? "h-4 w-4" : "h-4 w-4";

  return (
    <div className="flex shrink-0 items-center gap-2">
      <button
        type="button"
        onClick={onOpenQr}
        aria-label={t("shareRoom")}
        title={t("shareRoom")}
        className={`flex ${dim} items-center justify-center rounded-full bg-white/[0.14] text-white/90 backdrop-blur-md transition hover:bg-white/[0.24] hover:text-white active:scale-95`}
      >
        <QrCode className={iconDim} />
      </button>
      <button
        type="button"
        onClick={onLeave}
        aria-label={t("leaveRoom")}
        title={t("leaveRoom")}
        className={`flex ${dim} items-center justify-center rounded-full bg-white/[0.14] text-white/90 backdrop-blur-md transition hover:bg-red-500/35 hover:text-white active:scale-95`}
      >
        <LogOut className={iconDim} />
      </button>
    </div>
  );
}

interface NowPlayingArtworkProps {
  nowPlaying: NowPlaying;
  onOpenQr: () => void;
  onLeave: () => void;
}

/**
 * Full-bleed Apple Music artwork + left-aligned track title/artist + QR & Exit buttons.
 * No card container; sits directly over the full-page AmbientBackdrop.
 */
export const NowPlayingArtwork = memo(function NowPlayingArtwork({
  nowPlaying,
  onOpenQr,
  onLeave,
}: NowPlayingArtworkProps) {
  const { t } = useT();
  const hasTrack = Boolean(nowPlaying.trackUri);

  return (
    <div className="flex w-full flex-col items-center">
      {/* Album Art with Apple Music play/pause scale spring */}
      <motion.div
        animate={{ scale: hasTrack && nowPlaying.isPlaying ? 1 : 0.9 }}
        transition={{ type: "spring", stiffness: 260, damping: 26 }}
        className="relative aspect-square w-full max-w-[300px] overflow-hidden rounded-2xl bg-white/[0.08] shadow-[0_24px_60px_rgba(0,0,0,0.45)] sm:max-w-[340px] lg:max-w-[370px]"
      >
        {nowPlaying.albumArtUrl ? (
          <img
            src={nowPlaying.albumArtUrl}
            alt={nowPlaying.title || t("nowPlaying")}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <Music2 className="h-16 w-16 text-white/30" />
          </div>
        )}
      </motion.div>

      {/* Track Title/Artist on Left + QR & Exit Buttons on Right */}
      <div className="mt-7 flex w-full items-center justify-between gap-3">
        <div className="min-w-0 flex-1 text-left">
          <h2 className="truncate text-xl font-bold tracking-tight text-white sm:text-2xl">
            {hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying")}
          </h2>
          <p className="mt-0.5 truncate text-base font-medium text-white/65">
            {hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint")}
          </p>
        </div>

        <TrackHeaderActions onOpenQr={onOpenQr} onLeave={onLeave} size="md" />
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
 * Compact Apple Music top mini-player header used in Lyrics & Queue views on mobile.
 * Replaces Star / More buttons with QR Code and Exit buttons.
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
        className="group flex min-w-0 flex-1 items-center gap-3 text-left"
        title={t("nowPlaying")}
      >
        <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-white/10 shadow-md transition group-hover:scale-[1.03]">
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
          <p className="truncate text-sm font-bold leading-snug text-white">
            {hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying")}
          </p>
          <p className="truncate text-xs font-medium text-white/65">
            {hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint")}
          </p>
        </div>
      </button>

      <TrackHeaderActions onOpenQr={onOpenQr} onLeave={onLeave} size="sm" />
    </div>
  );
});

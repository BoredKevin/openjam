import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import {
  FastForward,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Speaker,
  Volume2,
} from "lucide-react";
import { useT } from "../../i18n";
import type { NowPlaying, Permissions, Role } from "../../types/openjam";
import { GlassButton, GlassCard } from "../glass/GlassCard";

interface NowPlayingHeroProps {
  nowPlaying: NowPlaying;
  activeDeviceName: string | null;
  permissions: Permissions;
  role: Role;
  memberId: string;
  activeMemberCount: number;
  onPlaybackAction: (
    action: "play" | "pause" | "next" | "prev" | "seek" | "volume",
    payload?: { positionMs?: number; volumePercent?: number }
  ) => Promise<void>;
  onVoteSkip: () => Promise<void>;
}

function formatTime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function NowPlayingHero({
  nowPlaying,
  activeDeviceName,
  permissions,
  role,
  memberId,
  activeMemberCount,
  onPlaybackAction,
  onVoteSkip,
}: NowPlayingHeroProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";
  const [displayPosMs, setDisplayPosMs] = useState(nowPlaying.positionMs);
  const [draggingPosMs, setDraggingPosMs] = useState<number | null>(null);
  const [volume, setVolume] = useState(nowPlaying.volumePercent);

  useEffect(() => {
    setVolume(nowPlaying.volumePercent);
  }, [nowPlaying.volumePercent]);

  // Smooth 60fps progress interpolation using updatedAt
  useEffect(() => {
    if (!nowPlaying.isPlaying || nowPlaying.durationMs <= 0) {
      setDisplayPosMs(nowPlaying.positionMs);
      return;
    }

    let rafId = 0;
    const tick = () => {
      const elapsed = Math.max(0, Date.now() - nowPlaying.updatedAt);
      const next = Math.min(nowPlaying.durationMs, nowPlaying.positionMs + elapsed);
      setDisplayPosMs(next);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    nowPlaying.isPlaying,
    nowPlaying.positionMs,
    nowPlaying.durationMs,
    nowPlaying.updatedAt,
  ]);

  const effectivePos = draggingPosMs ?? displayPosMs;
  const hasTrack = Boolean(nowPlaying.trackUri);
  const hasVoted = nowPlaying.skipVotes.includes(memberId);
  const requiredVotes = Math.max(
    1,
    Math.ceil(Math.max(1, activeMemberCount) * permissions.voteSkipRatio)
  );
  const canAdjustVolume = isPrivileged || permissions.allowGuestVolume;

  return (
    <GlassCard className="flex flex-col items-center p-6 sm:p-8">
      <div className="mb-5 flex w-full items-center justify-between text-xs text-white/60">
        <span className="font-medium uppercase tracking-wider">{t("nowPlaying")}</span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.07] px-3 py-1 text-white/85">
          <Speaker className="h-3.5 w-3.5 text-emerald-300" />
          <span className="max-w-[160px] truncate">
            {activeDeviceName || t("noActiveSpeaker")}
          </span>
        </span>
      </div>

      {/* Album Art */}
      <motion.div
        animate={{ scale: hasTrack && nowPlaying.isPlaying ? 1 : 0.93 }}
        transition={{ type: "spring", stiffness: 260, damping: 24 }}
        className="relative aspect-square w-full max-w-[280px] overflow-hidden rounded-3xl border border-white/20 bg-white/[0.06] shadow-glass sm:max-w-[300px]"
      >
        {nowPlaying.albumArtUrl ? (
          <img
            src={nowPlaying.albumArtUrl}
            alt={nowPlaying.title || t("nowPlaying")}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <Music2 className="h-16 w-16 text-white/25" />
          </div>
        )}
      </motion.div>

      {/* Track Metadata */}
      <div className="mt-6 w-full text-center">
        <h2 className="truncate text-xl font-bold tracking-tight text-white sm:text-2xl">
          {hasTrack ? nowPlaying.title || t("unknownTrack") : t("nothingPlaying")}
        </h2>
        <p className="mt-1 truncate text-sm text-white/65">
          {hasTrack ? nowPlaying.artist || t("unknownArtist") : t("nothingPlayingHint")}
        </p>
      </div>

      {/* 60fps Interpolated Scrub Bar */}
      <div className="mt-6 w-full">
        <input
          type="range"
          min={0}
          max={Math.max(1, nowPlaying.durationMs)}
          value={effectivePos}
          disabled={!isPrivileged || !hasTrack}
          onChange={(e) => setDraggingPosMs(Number(e.target.value))}
          onMouseUp={() => {
            if (draggingPosMs !== null) {
              const target = draggingPosMs;
              setDraggingPosMs(null);
              void onPlaybackAction("seek", { positionMs: target });
            }
          }}
          onTouchEnd={() => {
            if (draggingPosMs !== null) {
              const target = draggingPosMs;
              setDraggingPosMs(null);
              void onPlaybackAction("seek", { positionMs: target });
            }
          }}
          aria-label="Playback position"
          className="glass-slider w-full disabled:cursor-default"
        />
        <div className="tabular-nums mt-1.5 flex justify-between text-xs text-white/55">
          <span>{formatTime(effectivePos)}</span>
          <span>{formatTime(nowPlaying.durationMs)}</span>
        </div>
      </div>

      {/* Adaptive Transport Controls */}
      <div className="mt-5 flex items-center justify-center gap-3">
        {isPrivileged ? (
          <>
            <GlassButton
              variant="glass"
              className="h-12 w-12 rounded-full p-0"
              onClick={() => void onPlaybackAction("prev")}
              aria-label="Previous"
            >
              <SkipBack className="h-5 w-5" />
            </GlassButton>
            <GlassButton
              variant="primary"
              className="h-14 w-14 rounded-full p-0"
              onClick={() =>
                void onPlaybackAction(nowPlaying.isPlaying ? "pause" : "play")
              }
              aria-label={nowPlaying.isPlaying ? "Pause" : "Play"}
            >
              {nowPlaying.isPlaying ? (
                <Pause className="h-6 w-6 fill-current" />
              ) : (
                <Play className="ml-0.5 h-6 w-6 fill-current" />
              )}
            </GlassButton>
            <GlassButton
              variant="glass"
              className="h-12 w-12 rounded-full p-0"
              onClick={() => void onPlaybackAction("next")}
              aria-label="Next"
            >
              <SkipForward className="h-5 w-5" />
            </GlassButton>
          </>
        ) : permissions.allowGuestSkip === "anyone" ? (
          <GlassButton
            variant="glass"
            onClick={() => void onPlaybackAction("next")}
            disabled={!hasTrack}
            className="rounded-full px-5"
          >
            <FastForward className="h-4 w-4" />
            <span>{t("skipNow")}</span>
          </GlassButton>
        ) : permissions.allowGuestSkip === "vote" ? (
          <GlassButton
            variant={hasVoted ? "primary" : "glass"}
            onClick={() => void onVoteSkip()}
            disabled={!hasTrack || hasVoted}
            className="tabular-nums rounded-full px-5"
          >
            <FastForward className="h-4 w-4" />
            <span>
              {hasVoted ? t("votedSkip") : t("voteSkip")} ({nowPlaying.skipVotes.length}/
              {requiredVotes})
            </span>
          </GlassButton>
        ) : null}
      </div>

      {/* Volume Slider */}
      {canAdjustVolume && (
        <div className="mt-6 flex w-full max-w-xs items-center gap-3">
          <Volume2 className="h-4 w-4 shrink-0 text-white/60" />
          <input
            type="range"
            min={0}
            max={100}
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            onMouseUp={() => void onPlaybackAction("volume", { volumePercent: volume })}
            onTouchEnd={() => void onPlaybackAction("volume", { volumePercent: volume })}
            aria-label="Volume"
            className="glass-slider w-full"
          />
          <span className="tabular-nums w-8 text-right text-xs text-white/55">
            {volume}%
          </span>
        </div>
      )}
    </GlassCard>
  );
}

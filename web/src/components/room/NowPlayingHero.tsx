import { memo, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  FastForward,
  Loader2,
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

interface PlaybackScrubberProps {
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  updatedAt: number;
  disabled: boolean;
  onSeek: (targetMs: number) => void;
}

/**
 * Isolated scrubber: updates range DOM value & --progress CSS var at 60fps via ref
 * without re-rendering React; only updates the mm:ss label at 1Hz when seconds change.
 */
const PlaybackScrubber = memo(function PlaybackScrubber({
  positionMs,
  durationMs,
  isPlaying,
  updatedAt,
  disabled,
  onSeek,
}: PlaybackScrubberProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef<number | null>(null);
  const optimisticSeekRef = useRef<{ targetMs: number; baseUpdatedAt: number; expiresAt: number } | null>(null);
  const [displaySec, setDisplaySec] = useState(() => Math.floor(positionMs / 1000));

  const syncDom = (ms: number) => {
    const safeMax = Math.max(1, durationMs);
    const clamped = Math.max(0, Math.min(safeMax, ms));
    const el = inputRef.current;
    if (el) {
      el.value = String(Math.round(clamped));
      const pct = durationMs > 0 ? (clamped / durationMs) * 100 : 0;
      el.style.setProperty("--progress", `${pct.toFixed(2)}%`);
    }
    const sec = Math.floor(clamped / 1000);
    setDisplaySec((prev) => (prev === sec ? prev : sec));
  };

  // Clear optimistic seek lock once server confirms a newer updatedAt
  useEffect(() => {
    if (
      optimisticSeekRef.current &&
      updatedAt > optimisticSeekRef.current.baseUpdatedAt
    ) {
      optimisticSeekRef.current = null;
    }
  }, [updatedAt]);

  useEffect(() => {
    const computeCurrentMs = () => {
      if (draggingRef.current !== null) return draggingRef.current;
      const opt = optimisticSeekRef.current;
      if (opt) {
        if (Date.now() < opt.expiresAt) {
          return opt.targetMs;
        }
        optimisticSeekRef.current = null;
      }
      if (!isPlaying || durationMs <= 0) return positionMs;
      const elapsed = Math.max(0, Date.now() - updatedAt);
      return Math.min(durationMs, positionMs + elapsed);
    };

    syncDom(computeCurrentMs());

    if (!isPlaying || durationMs <= 0) {
      return;
    }

    let rafId = 0;
    const tick = () => {
      if (draggingRef.current === null) {
        syncDom(computeCurrentMs());
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, positionMs, durationMs, updatedAt]);

  const commitSeek = () => {
    if (draggingRef.current === null) return;
    const target = draggingRef.current;
    draggingRef.current = null;
    optimisticSeekRef.current = {
      targetMs: target,
      baseUpdatedAt: updatedAt,
      expiresAt: Date.now() + 1400,
    };
    syncDom(target);
    onSeek(target);
  };

  return (
    <div className="mt-6 w-full">
      <input
        ref={inputRef}
        type="range"
        min={0}
        max={Math.max(1, durationMs)}
        defaultValue={positionMs}
        disabled={disabled}
        onChange={(e) => {
          const val = Number(e.target.value);
          draggingRef.current = val;
          syncDom(val);
        }}
        onPointerUp={commitSeek}
        onKeyUp={commitSeek}
        onBlur={commitSeek}
        aria-label="Playback position"
        className="glass-slider w-full disabled:cursor-default"
      />
      <div className="tabular-nums mt-1.5 flex justify-between text-xs text-white/55">
        <span>{formatTime(displaySec * 1000)}</span>
        <span>{formatTime(durationMs)}</span>
      </div>
    </div>
  );
});

export const NowPlayingHero = memo(function NowPlayingHero({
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
  const [volume, setVolume] = useState(nowPlaying.volumePercent);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const volumeDraggingRef = useRef(false);

  useEffect(() => {
    if (!volumeDraggingRef.current) {
      setVolume(nowPlaying.volumePercent);
    }
  }, [nowPlaying.volumePercent]);

  const runAction = async (
    action: "play" | "pause" | "next" | "prev" | "seek" | "volume",
    payload?: { positionMs?: number; volumePercent?: number }
  ) => {
    if (action !== "seek" && action !== "volume") {
      setPendingAction(action);
    }
    try {
      await onPlaybackAction(action, payload);
    } finally {
      if (action !== "seek" && action !== "volume") {
        setPendingAction(null);
      }
    }
  };

  const commitVolume = (targetVol: number) => {
    volumeDraggingRef.current = false;
    void runAction("volume", { volumePercent: targetVol });
  };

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
        animate={{ scale: hasTrack && nowPlaying.isPlaying ? 1 : 0.94 }}
        transition={{ type: "spring", stiffness: 260, damping: 26 }}
        className="relative aspect-square w-full max-w-[260px] overflow-hidden rounded-3xl border border-white/20 bg-white/[0.06] shadow-glass sm:max-w-[300px]"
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

      {/* Isolated 60fps DOM Scrubber (1Hz React renders) */}
      <PlaybackScrubber
        positionMs={nowPlaying.positionMs}
        durationMs={nowPlaying.durationMs}
        isPlaying={nowPlaying.isPlaying}
        updatedAt={nowPlaying.updatedAt}
        disabled={!isPrivileged || !hasTrack}
        onSeek={(targetMs) => void runAction("seek", { positionMs: targetMs })}
      />

      {/* Adaptive Transport Controls */}
      <div className="mt-5 flex items-center justify-center gap-3">
        {isPrivileged ? (
          <>
            <GlassButton
              variant="glass"
              className="h-12 w-12 rounded-full p-0"
              disabled={pendingAction !== null}
              onClick={() => void runAction("prev")}
              aria-label="Previous"
            >
              {pendingAction === "prev" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <SkipBack className="h-5 w-5" />
              )}
            </GlassButton>
            <GlassButton
              variant="primary"
              className="h-14 w-14 rounded-full p-0"
              disabled={pendingAction !== null}
              onClick={() => void runAction(nowPlaying.isPlaying ? "pause" : "play")}
              aria-label={nowPlaying.isPlaying ? "Pause" : "Play"}
            >
              {pendingAction === "play" || pendingAction === "pause" ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : nowPlaying.isPlaying ? (
                <Pause className="h-6 w-6 fill-current" />
              ) : (
                <Play className="ml-0.5 h-6 w-6 fill-current" />
              )}
            </GlassButton>
            <GlassButton
              variant="glass"
              className="h-12 w-12 rounded-full p-0"
              disabled={pendingAction !== null}
              onClick={() => void runAction("next")}
              aria-label="Next"
            >
              {pendingAction === "next" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <SkipForward className="h-5 w-5" />
              )}
            </GlassButton>
          </>
        ) : permissions.allowGuestSkip === "anyone" ? (
          <GlassButton
            variant="glass"
            onClick={() => void runAction("next")}
            disabled={!hasTrack || pendingAction !== null}
            className="rounded-full px-5"
          >
            {pendingAction === "next" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <FastForward className="h-4 w-4" />
            )}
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
            style={{ "--progress": `${volume}%` } as React.CSSProperties}
            onChange={(e) => {
              volumeDraggingRef.current = true;
              setVolume(Number(e.target.value));
            }}
            onPointerUp={(e) => commitVolume(Number(e.currentTarget.value))}
            onKeyUp={(e) => commitVolume(Number(e.currentTarget.value))}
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
});

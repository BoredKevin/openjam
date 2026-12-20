import { memo, useEffect, useRef, useState } from "react";
import {
  Airplay,
  FastForward,
  ListMusic,
  MessageSquareQuote,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
} from "lucide-react";
import { useT } from "../../i18n";
import type { NowPlaying, Permissions, Role } from "../../types/openjam";

export type PlayerViewMode = "artwork" | "lyrics" | "queue";

interface PlayerDockProps {
  nowPlaying: NowPlaying;
  activeDeviceName: string | null;
  permissions: Permissions;
  role: Role;
  memberId: string;
  activeMemberCount: number;
  activeMode: PlayerViewMode;
  upNextCount: number;
  compact?: boolean;
  onToggleMode: (mode: "lyrics" | "queue") => void;
  onOpenAirplay: () => void;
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
 * without re-rendering React; only updates the elapsed/remaining labels at 1Hz.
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
  const optimisticSeekRef = useRef<{
    targetMs: number;
    baseUpdatedAt: number;
    expiresAt: number;
  } | null>(null);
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

  const remainingMs = Math.max(0, durationMs - displaySec * 1000);

  return (
    <div className="w-full">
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
        className="apple-slider w-full"
      />
      <div className="tabular-nums -mt-0.5 flex justify-between text-[11px] font-medium text-white/60">
        <span>{formatTime(displaySec * 1000)}</span>
        <span>-{formatTime(remainingMs)}</span>
      </div>
    </div>
  );
});

export const PlayerDock = memo(function PlayerDock({
  nowPlaying,
  activeDeviceName,
  permissions,
  role,
  memberId,
  activeMemberCount,
  activeMode,
  upNextCount,
  compact = false,
  onToggleMode,
  onOpenAirplay,
  onPlaybackAction,
  onVoteSkip,
}: PlayerDockProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";
  const [volume, setVolume] = useState(nowPlaying.volumePercent);
  const volumeDraggingRef = useRef(false);

  useEffect(() => {
    if (!volumeDraggingRef.current) {
      setVolume(nowPlaying.volumePercent);
    }
  }, [nowPlaying.volumePercent]);

  const commitVolume = (targetVol: number) => {
    volumeDraggingRef.current = false;
    void onPlaybackAction("volume", { volumePercent: targetVol });
  };

  const hasTrack = Boolean(nowPlaying.trackUri);
  const hasVoted = nowPlaying.skipVotes.includes(memberId);
  const requiredVotes = Math.max(
    1,
    Math.ceil(Math.max(1, activeMemberCount) * permissions.voteSkipRatio)
  );
  const canAdjustVolume = isPrivileged || permissions.allowGuestVolume;
  const showTransportRow =
    isPrivileged ||
    permissions.allowGuestSkip === "anyone" ||
    permissions.allowGuestSkip === "vote";

  return (
    <div className="w-full shrink-0">
      {/* Apple Music Scrubber */}
      <PlaybackScrubber
        positionMs={nowPlaying.positionMs}
        durationMs={nowPlaying.durationMs}
        isPlaying={nowPlaying.isPlaying}
        updatedAt={nowPlaying.syncedAtLocalMs ?? nowPlaying.updatedAt}
        disabled={!isPrivileged || !hasTrack}
        onSeek={(targetMs) => void onPlaybackAction("seek", { positionMs: targetMs })}
      />

      {/* Transport Controls (Host/Co-Host) or Vote Skip (Guest) */}
      {showTransportRow && (
        <div
          className={`flex items-center justify-center ${
            compact ? "mt-1.5 min-h-[2.5rem]" : "mt-3 min-h-[3rem]"
          }`}
        >
          {isPrivileged ? (
            <div className={`flex items-center justify-center ${compact ? "gap-7" : "gap-10"}`}>
              <button
                type="button"
                onClick={() => void onPlaybackAction("prev")}
                aria-label="Previous"
                className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 ${
                  compact ? "h-10 w-10" : "h-12 w-12"
                }`}
              >
                <SkipBack className={`${compact ? "h-5 w-5" : "h-7 w-7"} fill-current`} />
              </button>
              <button
                type="button"
                onClick={() =>
                  void onPlaybackAction(nowPlaying.isPlaying ? "pause" : "play")
                }
                aria-label={nowPlaying.isPlaying ? "Pause" : "Play"}
                className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 ${
                  compact ? "h-11 w-11" : "h-14 w-14"
                }`}
              >
                {nowPlaying.isPlaying ? (
                  <Pause className={`${compact ? "h-7 w-7" : "h-9 w-9"} fill-current`} />
                ) : (
                  <Play className={`ml-0.5 ${compact ? "h-7 w-7" : "h-9 w-9"} fill-current`} />
                )}
              </button>
              <button
                type="button"
                onClick={() => void onPlaybackAction("next")}
                aria-label="Next"
                className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 ${
                  compact ? "h-10 w-10" : "h-12 w-12"
                }`}
              >
                <SkipForward className={`${compact ? "h-5 w-5" : "h-7 w-7"} fill-current`} />
              </button>
            </div>
          ) : permissions.allowGuestSkip === "anyone" ? (
            <button
              type="button"
              onClick={() => void onPlaybackAction("next")}
              disabled={!hasTrack}
              className={`inline-flex items-center gap-2 rounded-full bg-white/[0.16] font-semibold text-white backdrop-blur-md transition hover:bg-white/[0.24] active:scale-95 disabled:opacity-45 ${
                compact ? "px-4 py-1.5 text-xs" : "px-6 py-2.5 text-sm"
              }`}
            >
              <FastForward className="h-4 w-4 fill-current" />
              <span>{t("skipNow")}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void onVoteSkip()}
              disabled={!hasTrack || hasVoted}
              className={`tabular-nums inline-flex items-center gap-2 rounded-full font-semibold backdrop-blur-md transition active:scale-95 disabled:cursor-default ${
                compact ? "px-4 py-1.5 text-xs" : "px-6 py-2.5 text-sm"
              } ${
                hasVoted
                  ? "bg-white text-neutral-950"
                  : "bg-white/[0.16] text-white hover:bg-white/[0.24] disabled:opacity-45"
              }`}
            >
              <FastForward className="h-4 w-4 fill-current" />
              <span>
                {hasVoted ? t("votedSkip") : t("voteSkip")} ({nowPlaying.skipVotes.length}/
                {requiredVotes})
              </span>
            </button>
          )}
        </div>
      )}

      {/* Apple Music Volume Bar */}
      {canAdjustVolume && (
        <div className={`flex w-full items-center gap-3 ${compact ? "mt-1.5" : "mt-3"}`}>
          <Volume1 className="h-3.5 w-3.5 shrink-0 text-white/60" />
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
            className="apple-slider w-full"
          />
          <Volume2 className="h-3.5 w-3.5 shrink-0 text-white/60" />
        </div>
      )}

      {/* Apple Music 3-Icon Bottom Action Bar */}
      <div className={`grid grid-cols-3 items-center ${compact ? "mt-2" : "mt-3.5"}`}>
        {/* Left: Lyrics Toggle */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => onToggleMode("lyrics")}
            aria-label={t("lyricsTab")}
            aria-pressed={activeMode === "lyrics"}
            title={t("lyricsTab")}
            className={`flex items-center justify-center rounded-full transition active:scale-95 ${
              compact ? "h-9 w-9" : "h-10 w-10"
            } ${
              activeMode === "lyrics"
                ? "bg-white/90 text-neutral-950 shadow-sm"
                : "text-white/70 hover:bg-white/10 hover:text-white"
            }`}
          >
            <MessageSquareQuote className={compact ? "h-4 w-4" : "h-5 w-5"} />
          </button>
        </div>

        {/* Center: AirPlay + Current Speaker (Opens Host PIN / Speaker & Room Settings) */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={onOpenAirplay}
            aria-label={isPrivileged ? t("airplayHostSettings") : t("airplayUnlockHost")}
            title={isPrivileged ? t("airplayHostSettings") : t("airplayUnlockHost")}
            className="group flex max-w-[165px] flex-col items-center justify-center gap-0.5 rounded-2xl px-2.5 py-1 text-center transition hover:bg-white/10 active:scale-95"
          >
            <Airplay
              className={`${compact ? "h-4 w-4" : "h-5 w-5"} transition ${
                isPrivileged
                  ? "text-white"
                  : "text-white/80 group-hover:text-white"
              }`}
            />
            <span className="w-full truncate text-[10px] font-semibold leading-tight tracking-tight text-white/80 group-hover:text-white">
              {activeDeviceName || t("noActiveSpeaker")}
            </span>
          </button>
        </div>

        {/* Right: Queue (+ Inline Search) Toggle */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => onToggleMode("queue")}
            aria-label={t("upNext")}
            aria-pressed={activeMode === "queue"}
            title={t("upNext")}
            className={`relative flex items-center justify-center rounded-full transition active:scale-95 ${
              compact ? "h-9 w-9" : "h-10 w-10"
            } ${
              activeMode === "queue"
                ? "bg-white/90 text-neutral-950 shadow-sm"
                : "text-white/70 hover:bg-white/10 hover:text-white"
            }`}
          >
            <ListMusic className={compact ? "h-4 w-4" : "h-5 w-5"} />
            {upNextCount > 0 && activeMode !== "queue" && (
              <span className="tabular-nums absolute -right-1 -top-0.5 flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-white/25 px-1 text-[10px] font-bold text-white backdrop-blur-md">
                {upNextCount > 99 ? "99+" : upNextCount}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
});

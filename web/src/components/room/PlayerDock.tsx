import { memo, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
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
  /** When true (auto-hidden while reading lyrics on portrait mobile), collapses scrubber/transport/volume while keeping the bottom 3-icon bar stationary. */
  hideUpperControls?: boolean;
  /** Locks and grays out playback controls while waiting for a server response or when disconnected. */
  actionLocked?: boolean;
  /** Freezes local scrubber progression until server timestamps stabilize. */
  frozen?: boolean;
  onUserInteract?: () => void;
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
  frozen?: boolean;
  onSeek: (targetMs: number) => void;
  onInteract?: () => void;
}

const PlaybackScrubber = memo(function PlaybackScrubber({
  positionMs,
  durationMs,
  isPlaying,
  updatedAt,
  disabled,
  frozen = false,
  onSeek,
  onInteract,
}: PlaybackScrubberProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef<number | null>(null);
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
    // Freeze local scrubber motion while awaiting server confirmation / timestamp stability
    if (frozen) {
      return;
    }

    const computeCurrentMs = () => {
      if (draggingRef.current !== null) return draggingRef.current;
      if (!isPlaying || durationMs <= 0) return positionMs;
      const elapsed = Math.max(0, Date.now() - updatedAt);
      return Math.min(durationMs, positionMs + elapsed);
    };

    syncDom(computeCurrentMs());

    if (!isPlaying || durationMs <= 0) {
      return;
    }

    const tick = () => {
      if (!document.hidden && draggingRef.current === null) {
        syncDom(computeCurrentMs());
      }
    };
    const intervalId = window.setInterval(tick, 250);
    const onVisibility = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [frozen, isPlaying, positionMs, durationMs, updatedAt]);

  const commitSeek = () => {
    if (draggingRef.current === null) return;
    const target = draggingRef.current;
    draggingRef.current = null;
    if (disabled) return;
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
        onPointerDown={onInteract}
        onChange={(e) => {
          onInteract?.();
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
      <div
        className={`tabular-nums flex justify-between text-xs font-medium ${
          disabled ? "text-white/40" : "text-white/65"
        }`}
      >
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
  hideUpperControls = false,
  actionLocked = false,
  frozen = false,
  onUserInteract,
  onToggleMode,
  onOpenAirplay,
  onPlaybackAction,
  onVoteSkip,
}: PlayerDockProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";
  const clampVol = (v: number) =>
    Math.max(0, Math.min(100, Math.round(Number.isFinite(v) ? v : 100)));
  const [volume, setVolume] = useState(() => clampVol(nowPlaying.volumePercent));
  const volumeDraggingRef = useRef(false);

  useEffect(() => {
    if (!volumeDraggingRef.current) {
      setVolume(clampVol(nowPlaying.volumePercent));
    }
  }, [nowPlaying.volumePercent]);

  const commitVolume = (targetVol: number) => {
    volumeDraggingRef.current = false;
    onUserInteract?.();
    void onPlaybackAction("volume", { volumePercent: targetVol });
  };

  const hasTrack = Boolean(nowPlaying.trackUri);
  const hasVoted = nowPlaying.skipVotes.includes(memberId);
  const requiredVotes = Math.max(
    1,
    Math.ceil(Math.max(1, activeMemberCount) * permissions.voteSkipRatio)
  );
  const canAdjustVolume = (isPrivileged || permissions.allowGuestVolume) && !actionLocked;

  return (
    <div className="w-full shrink-0" onPointerDownCapture={onUserInteract}>
      {/* Collapsible Upper Controls (auto-hides while reading lyrics in portrait, expands on tap) */}
      <AnimatePresence initial={false}>
        {!hideUpperControls && (
          <motion.div
            key="upper-controls"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <div className={compact ? "pb-2" : "pb-3.5"}>
              {/* Apple Music Scrubber (grayed out for guests) */}
              <PlaybackScrubber
                positionMs={nowPlaying.positionMs}
                durationMs={nowPlaying.durationMs}
                isPlaying={nowPlaying.isPlaying}
                updatedAt={nowPlaying.syncedAtLocalMs ?? nowPlaying.updatedAt}
                disabled={!isPrivileged || !hasTrack || actionLocked}
                frozen={frozen}
                onSeek={(targetMs) => void onPlaybackAction("seek", { positionMs: targetMs })}
                onInteract={onUserInteract}
              />

              {/* Fixed-height Transport / Vote Skip Slot */}
              <div
                className={`flex items-center justify-center ${
                  compact ? "mt-2 h-11" : "mt-3.5 h-14"
                }`}
              >
                {isPrivileged ? (
                  <div
                    className={`flex items-center justify-center ${
                      compact ? "gap-7" : "gap-11"
                    }`}
                  >
                    <button
                      type="button"
                      disabled={actionLocked}
                      onClick={() => void onPlaybackAction("prev")}
                      aria-label="Previous"
                      className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 disabled:pointer-events-none disabled:opacity-35 ${
                        compact ? "h-10 w-10" : "h-12 w-12"
                      }`}
                    >
                      <SkipBack className={`${compact ? "h-5 w-5" : "h-8 w-8"} fill-current`} />
                    </button>
                    <button
                      type="button"
                      disabled={actionLocked}
                      onClick={() =>
                        void onPlaybackAction(nowPlaying.isPlaying ? "pause" : "play")
                      }
                      aria-label={nowPlaying.isPlaying ? "Pause" : "Play"}
                      className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 disabled:pointer-events-none disabled:opacity-35 ${
                        compact ? "h-11 w-11" : "h-14 w-14"
                      }`}
                    >
                      {nowPlaying.isPlaying ? (
                        <Pause className={`${compact ? "h-7 w-7" : "h-10 w-10"} fill-current`} />
                      ) : (
                        <Play
                          className={`ml-0.5 ${compact ? "h-7 w-7" : "h-10 w-10"} fill-current`}
                        />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={actionLocked}
                      onClick={() => void onPlaybackAction("next")}
                      aria-label="Next"
                      className={`flex items-center justify-center rounded-full text-white transition active:scale-90 hover:bg-white/10 disabled:pointer-events-none disabled:opacity-35 ${
                        compact ? "h-10 w-10" : "h-12 w-12"
                      }`}
                    >
                      <SkipForward className={`${compact ? "h-5 w-5" : "h-8 w-8"} fill-current`} />
                    </button>
                  </div>
                ) : permissions.allowGuestSkip === "anyone" ? (
                  <button
                    type="button"
                    onClick={() => void onPlaybackAction("next")}
                    disabled={!hasTrack || actionLocked}
                    className={`inline-flex items-center gap-2.5 rounded-full bg-white/[0.18] font-semibold text-white transition hover:bg-white/[0.26] active:scale-95 disabled:opacity-45 ${
                      compact ? "h-9 px-5 text-xs" : "h-12 px-7 text-[15px]"
                    }`}
                  >
                    <FastForward className="h-4 w-4 fill-current" />
                    <span>{t("skipNow")}</span>
                  </button>
                ) : permissions.allowGuestSkip === "vote" ? (
                  <button
                    type="button"
                    onClick={() => void onVoteSkip()}
                    disabled={!hasTrack || hasVoted || actionLocked}
                    className={`tabular-nums inline-flex items-center gap-2.5 rounded-full font-semibold transition active:scale-95 disabled:cursor-default ${
                      compact ? "h-9 px-5 text-xs" : "h-12 px-7 text-[15px]"
                    } ${
                      hasVoted
                        ? "bg-white text-neutral-950"
                        : "bg-white/[0.18] text-white hover:bg-white/[0.26] disabled:opacity-45"
                    }`}
                  >
                    <FastForward className="h-4 w-4 fill-current" />
                    <span>
                      {hasVoted ? t("votedSkip") : t("voteSkip")} ({nowPlaying.skipVotes.length}/
                      {requiredVotes})
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled
                    className={`inline-flex items-center gap-2 rounded-full bg-white/[0.08] font-semibold text-white/35 ${
                      compact ? "h-9 px-5 text-xs" : "h-12 px-7 text-[15px]"
                    }`}
                  >
                    <FastForward className="h-4 w-4" />
                    <span>{t("voteSkip")}</span>
                  </button>
                )}
              </div>

              {/* Apple Music Volume Bar — always visible, grayed out when user lacks permission */}
              <div className={`flex w-full items-center gap-3 ${compact ? "mt-2" : "mt-3.5"}`}>
                <Volume1
                  className={`h-4 w-4 shrink-0 ${
                    canAdjustVolume ? "text-white/65" : "text-white/30"
                  }`}
                />
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={volume}
                  disabled={!canAdjustVolume}
                  style={{ "--progress": `${volume}%` } as React.CSSProperties}
                  onPointerDown={onUserInteract}
                  onChange={(e) => {
                    if (!canAdjustVolume) return;
                    volumeDraggingRef.current = true;
                    onUserInteract?.();
                    setVolume(Number(e.target.value));
                  }}
                  onPointerUp={(e) => {
                    if (!canAdjustVolume) return;
                    commitVolume(Number(e.currentTarget.value));
                  }}
                  onKeyUp={(e) => {
                    if (!canAdjustVolume) return;
                    commitVolume(Number(e.currentTarget.value));
                  }}
                  aria-label="Volume"
                  className="apple-slider w-full"
                />
                <Volume2
                  className={`h-4 w-4 shrink-0 ${
                    canAdjustVolume ? "text-white/65" : "text-white/30"
                  }`}
                />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Stationary Bottom 3-Icon Action Bar (never changes vertical position or clips speaker label) */}
      <div className={`grid grid-cols-3 items-center ${compact ? "min-h-[3rem]" : "min-h-[3.75rem]"}`}>
        {/* Left: Lyrics Toggle */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => onToggleMode("lyrics")}
            aria-label={t("lyricsTab")}
            aria-pressed={activeMode === "lyrics"}
            title={t("lyricsTab")}
            className={`flex items-center justify-center rounded-full transition active:scale-95 ${
              compact ? "h-10 w-10" : "h-12 w-12"
            } ${
              activeMode === "lyrics"
                ? "bg-white/90 text-neutral-950 shadow-sm"
                : "text-white/75 hover:bg-white/10 hover:text-white"
            }`}
          >
            <MessageSquareQuote className={compact ? "h-5 w-5" : "h-6 w-6"} />
          </button>
        </div>

        {/* Center: AirPlay + Current Speaker */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={onOpenAirplay}
            aria-label={isPrivileged ? t("airplayHostSettings") : t("airplayUnlockHost")}
            title={isPrivileged ? t("airplayHostSettings") : t("airplayUnlockHost")}
            className="group flex max-w-[180px] flex-col items-center justify-center gap-0.5 rounded-2xl px-3 py-1 text-center transition hover:bg-white/10 active:scale-95"
          >
            <Airplay
              className={`${compact ? "h-5 w-5" : "h-6 w-6"} transition ${
                isPrivileged ? "text-white" : "text-white/80 group-hover:text-white"
              }`}
            />
            <span
              className={`w-full truncate font-semibold leading-tight tracking-tight text-white/85 group-hover:text-white ${
                compact ? "text-[10px]" : "text-xs"
              }`}
            >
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
              compact ? "h-10 w-10" : "h-12 w-12"
            } ${
              activeMode === "queue"
                ? "bg-white/90 text-neutral-950 shadow-sm"
                : "text-white/75 hover:bg-white/10 hover:text-white"
            }`}
          >
            <ListMusic className={compact ? "h-5 w-5" : "h-6 w-6"} />
            {upNextCount > 0 && activeMode !== "queue" && (
              <span className="tabular-nums absolute -right-0.5 top-0 flex h-4.5 min-w-[1.125rem] items-center justify-center rounded-full bg-white/25 px-1 text-[10px] font-bold text-white">
                {upNextCount > 99 ? "99+" : upNextCount}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
});

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { detectParser, type Lyric } from "@braccato/parsers";
import "@braccato/core/element";
import "@braccato/core/styles/variables.css";
import "@braccato/core/styles/lyrics.css";
import "@braccato/core/styles/instrumental.css";
import {
  Clock,
  ExternalLink,
  Focus,
  Loader2,
  Minus,
  Music2,
  Plus,
  RotateCcw,
} from "lucide-react";
import { useT } from "../../i18n";
import { coalesceSyllablesToWords } from "../../lib/lyricsCoalesce";
import type { BraccatoLyricsElement } from "../../types/braccato";
import type { LyricsState, NowPlaying, Role } from "../../types/openjam";

const OFFSET_STORAGE_KEY = "openjam_lyrics_offset_ms";
const OFFSET_MIN_MS = -5000;
const OFFSET_MAX_MS = 5000;
const OFFSET_STEP_MS = 100;

interface BraccatoLyricsPanelProps {
  nowPlaying: NowPlaying;
  lyrics: LyricsState | null;
  role: Role;
  onSeek?: (positionMs: number) => void;
}

function loadSavedOffsetMs(): number {
  try {
    const raw = localStorage.getItem(OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const num = Number(raw);
    if (!Number.isFinite(num)) return 0;
    return Math.max(OFFSET_MIN_MS, Math.min(OFFSET_MAX_MS, Math.round(num)));
  } catch {
    return 0;
  }
}

function saveOffsetMs(ms: number): void {
  try {
    localStorage.setItem(OFFSET_STORAGE_KEY, String(ms));
  } catch {
    // ignore storage quota errors
  }
}

const BRACCATO_THEME = `
/*
blyrics-letter-wave = false;
blyrics-hide-credits = true;
blyrics-target-scroll-pos-ratio = 0.36;
blyrics-long-word-threshold = 1500;
blyrics-swipe-lead-ratio = 0.08;
blyrics-swipe-duration-ratio = 1.45;
blyrics-line-scroll-duration = calc(560ms + log(var(--blyrics-line-scroll-abs-relative-index) + 2, 2.71828) * 65ms + (var(--blyrics-line-scroll-abs-relative-index) + 1) * 16ms);
blyrics-line-scroll-above-duration = calc(520ms + min(var(--blyrics-line-scroll-abs-relative-index), 6) * 18ms);
blyrics-line-scroll-below-duration = calc(580ms + log(var(--blyrics-line-scroll-abs-relative-index) + 2, 2.71828) * 65ms + (var(--blyrics-line-scroll-abs-relative-index) + 1) * 16ms);
blyrics-line-scroll-active-duration = 540ms;
blyrics-line-scroll-timing-function = cubic-bezier(0.22, 1, 0.36, 1);
*/

.blyrics-container {
  --blyrics-font-family: "Plus Jakarta Sans", system-ui, -apple-system, sans-serif;
  font-family: var(--blyrics-font-family);
  --blyrics-font-size: clamp(1.5rem, 2.6vw, 2.1rem);
  font-size: var(--blyrics-font-size);
  --blyrics-line-height: 1.24;
  --blyrics-font-weight: 800;
  --blyrics-text-color: #ffffff;
  --blyrics-active-opacity: 1;
  --blyrics-inactive-opacity: 0.48;
  --blyrics-glow-color: color(display-p3 1 1 1 / 0.42);
  --blyrics-highlight-glow-radius-from: 0.65rem;
  --blyrics-padding: 0.85rem 0;
  padding: 1rem 0.25rem 3.5rem;

  /* Smooth Apple Music edge fade */
  --blyrics-fade-top: 12%;
  --blyrics-fade-bottom: 16%;

  /* Past lines fade softer than upcoming lines */
  --blyrics-line-opacity-before: 1 0.32 0.18 0.10;
  --blyrics-line-opacity-after: 1 0.64 0.50 0.38;
  --blyrics-line-blur-before: 0 1.25px 2.5px 3.5px;
  --blyrics-line-blur-after: 0 0.5px 1.25px 2.25px;
  --blyrics-line-scale: 1 0.96 0.94;
  --blyrics-line-opacity-browsing: 0.80;
  --blyrics-scale: 0.96;
  --blyrics-active-scale: 1;
  --blyrics-scale-transition-duration: 0.24s;

  /* Apple Music word sweep, glow, gentle lift, and 3-dot instrumental breaks */
  --blyrics-animate-line-scale: 1;
  --blyrics-animate-highlight-swipe: 1;
  --blyrics-animate-highlight-glow: 1;
  --blyrics-animate-word-wobble: 0;
  --blyrics-animate-scroll: 1;
  --blyrics-lyric-scroll-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
  --blyrics-instrumental-icon: dots;
  --blyrics-instrumental-pulse-scale: 1.08;
  --blyrics-instrumental-idle-opacity: 0.35;
}

.blyrics--line,
.blyrics--word,
.blyrics-word-highlight {
  font-family: var(--blyrics-font-family) !important;
  letter-spacing: -0.02em;
}

.blyrics--line {
  font-size: var(--blyrics-font-size) !important;
  padding-block: 0.85rem !important;
  margin-block: 0 !important;
  contain: layout style;
  will-change: transform, opacity;
}

.blyrics--word {
  --blyrics-word-rest-transform: translateY(1.5px);
}

.blyrics-word-highlight[data-long-word] {
  --blyrics-glow-color: color(display-p3 1 1 1 / 0.72);
  --blyrics-highlight-glow-radius-from: 0.95rem;
}
`;

export const BraccatoLyricsPanel = memo(function BraccatoLyricsPanel({
  nowPlaying,
  lyrics,
  role,
  onSeek,
}: BraccatoLyricsPanelProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";
  const [offsetMs, setOffsetMs] = useState<number>(loadSavedOffsetMs);
  const [offsetOpen, setOffsetOpen] = useState<boolean>(false);
  const [autoscrollPaused, setAutoscrollPaused] = useState<boolean>(false);

  const lyricsElementRef = useRef<BraccatoLyricsElement | null>(null);
  const nowPlayingRef = useRef(nowPlaying);
  const offsetMsRef = useRef(offsetMs);
  const onSeekRef = useRef(onSeek);
  const isPrivilegedRef = useRef(isPrivileged);
  const prevLyricsRef = useRef<Lyric[] | null>(null);

  nowPlayingRef.current = nowPlaying;
  offsetMsRef.current = offsetMs;
  onSeekRef.current = onSeek;
  isPrivilegedRef.current = isPrivileged;

  const adjustOffset = (deltaMs: number) => {
    setOffsetMs((prev) => {
      const next = Math.max(OFFSET_MIN_MS, Math.min(OFFSET_MAX_MS, prev + deltaMs));
      saveOffsetMs(next);
      return next;
    });
  };

  const resetOffset = () => {
    setOffsetMs(0);
    saveOffsetMs(0);
  };

  // Parse raw TTML/LRC from host once per track update.
  const parsedLyrics = useMemo<Lyric[] | null>(() => {
    if (!lyrics || lyrics.status !== "ready" || !lyrics.data) return null;
    if (lyrics.format === "plain" || lyrics.syncType === "none") return null;

    try {
      const parser = detectParser(lyrics.data);
      if (!parser) return null;
      const durationMs = nowPlaying.durationMs > 0 ? nowPlaying.durationMs : 180_000;
      const parsed = parser.parse(lyrics.data, durationMs);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      return lyrics.syncType === "word" ? coalesceSyllablesToWords(parsed) : parsed;
    } catch {
      return null;
    }
  }, [lyrics?.data, lyrics?.status, lyrics?.format, lyrics?.syncType, nowPlaying.durationMs]);

  const plainLines = useMemo<string[]>(() => {
    if (!lyrics || lyrics.status !== "ready" || !lyrics.data) return [];
    if (parsedLyrics && parsedLyrics.length > 0) return [];
    if (lyrics.format === "ttml") return [];
    return lyrics.data.split(/\r?\n/);
  }, [lyrics?.data, lyrics?.status, lyrics?.format, parsedLyrics]);

  const hasSyncedLyrics = Boolean(parsedLyrics && parsedLyrics.length > 0);
  const hasPlainLyrics = !hasSyncedLyrics && plainLines.length > 0;

  const computeTimeSec = (): number => {
    const np = nowPlayingRef.current;
    let posMs = np.positionMs;
    if (np.isPlaying && np.durationMs > 0) {
      const anchorMs = np.syncedAtLocalMs ?? np.updatedAt;
      const elapsed = Math.max(0, Date.now() - anchorMs);
      posMs = Math.min(np.durationMs, np.positionMs + elapsed);
    }
    return Math.max(0, (posMs - offsetMsRef.current) / 1000);
  };

  // Bind parsed lyrics & Apple Music theme to <braccato-lyrics> and immediately seek to live clock
  useEffect(() => {
    const el = lyricsElementRef.current;
    if (!el) return;
    if (el.theme !== BRACCATO_THEME) {
      el.theme = BRACCATO_THEME;
    }
    let postLoadRaf: number | null = null;
    if (parsedLyrics !== prevLyricsRef.current) {
      prevLyricsRef.current = parsedLyrics;
      setAutoscrollPaused(false);
      el.lyrics = parsedLyrics;
      if (parsedLyrics && parsedLyrics.length > 0) {
        const snapToLive = () => {
          const target = lyricsElementRef.current;
          if (!target) return;
          target.currentTime = computeTimeSec();
          target.playing = nowPlayingRef.current.isPlaying;
        };
        snapToLive();
        postLoadRaf = window.requestAnimationFrame(snapToLive);
      }
    }
    return () => {
      if (postLoadRaf !== null) window.cancelAnimationFrame(postLoadRaf);
    };
  }, [parsedLyrics]);

  // O(1) interpolated playback clock (~25Hz rAF while playing, paused when hidden)
  useEffect(() => {
    if (!hasSyncedLyrics) return;

    let rafId: number | null = null;
    let lastTimeSec = -1;

    const syncNow = () => {
      const el = lyricsElementRef.current;
      if (!el || el.offsetParent === null) return;
      const timeSec = computeTimeSec();
      const playing = nowPlayingRef.current.isPlaying;
      el.currentTime = timeSec;
      el.playing = playing;
      lastTimeSec = timeSec;
    };

    const tick = () => {
      const el = lyricsElementRef.current;
      const playing = nowPlayingRef.current.isPlaying;
      if (el && el.offsetParent !== null) {
        const timeSec = computeTimeSec();
        if (Math.abs(timeSec - lastTimeSec) >= 0.04 || el.playing !== playing) {
          el.currentTime = timeSec;
          el.playing = playing;
          lastTimeSec = timeSec;
        }
      }
      if (playing && !document.hidden) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    const start = () => {
      syncNow();
      if (rafId === null && nowPlayingRef.current.isPlaying && !document.hidden) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      syncNow();
    };

    if (nowPlaying.isPlaying && !document.hidden) {
      start();
    } else {
      stop();
    }

    const onVisibility = () => {
      if (document.hidden) stop();
      else if (nowPlayingRef.current.isPlaying) start();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const el = lyricsElementRef.current;
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (el.offsetParent !== null) {
          syncNow();
        }
      });
      ro.observe(el);
    }

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      ro?.disconnect();
    };
  }, [
    hasSyncedLyrics,
    parsedLyrics,
    nowPlaying.isPlaying,
    nowPlaying.positionMs,
    nowPlaying.durationMs,
    nowPlaying.updatedAt,
    nowPlaying.syncedAtLocalMs,
    offsetMs,
  ]);

  // Interactive click-to-seek (host/co-host only) + user scroll detection
  useEffect(() => {
    const el = lyricsElementRef.current;
    if (!el || !hasSyncedLyrics) return;

    const handleLineClick = (event: Event) => {
      setAutoscrollPaused(false);
      if (!isPrivilegedRef.current || !onSeekRef.current) return;
      const detail = (event as CustomEvent<{ timeS?: number }>).detail;
      if (typeof detail?.timeS === "number") {
        const targetMs = Math.max(0, Math.round(detail.timeS * 1000 + offsetMsRef.current));
        onSeekRef.current(targetMs);
      }
    };

    const markUserScrolled = () => {
      el.renderer?.noteUserScroll();
      setAutoscrollPaused(true);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        markUserScrolled();
      }
    };

    el.addEventListener("braccato:line-click", handleLineClick);
    el.addEventListener("wheel", markUserScrolled, { passive: true });
    el.addEventListener("touchmove", markUserScrolled, { passive: true });
    el.addEventListener("keydown", handleKeyDown);
    return () => {
      el.removeEventListener("braccato:line-click", handleLineClick);
      el.removeEventListener("wheel", markUserScrolled);
      el.removeEventListener("touchmove", markUserScrolled);
      el.removeEventListener("keydown", handleKeyDown);
    };
  }, [hasSyncedLyrics]);

  const handleResumeAutoscroll = () => {
    const el = lyricsElementRef.current;
    setAutoscrollPaused(false);
    if (!el) return;
    if (typeof el.renderer?.resumeAutoscroll === "function") {
      el.renderer.resumeAutoscroll();
    } else if (typeof el.resumeAutoscroll === "function") {
      el.resumeAutoscroll();
    } else {
      const activeLine = el.querySelector<HTMLElement>(".blyrics--active");
      activeLine?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    el.currentTime = computeTimeSec();
  };

  const offsetSecondsLabel = `${offsetMs >= 0 ? "+" : ""}${(offsetMs / 1000).toFixed(1)}s`;
  const isUnisonSource = lyrics?.sourceLabel === "Unison";

  const renderAttribution = (className: string) => {
    if (!lyrics?.sourceLabel) return null;
    return (
      <div className={className}>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {isUnisonSource ? (
            <>
              {lyrics.sourceUrl ? (
                <a
                  href={lyrics.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-white/75 underline decoration-white/25 underline-offset-2 transition hover:text-white"
                >
                  <span>
                    {t("lyricsFrom")} {lyrics.sourceLabel}
                  </span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              ) : (
                <span className="font-semibold text-white/75">
                  {t("lyricsFrom")} {lyrics.sourceLabel}
                </span>
              )}
              {lyrics.submitterName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t("lyricsSubmittedBy")}</span>
                  {lyrics.submitterUrl ? (
                    <a
                      href={lyrics.submitterUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-semibold text-white/75 underline decoration-white/25 underline-offset-2 transition hover:text-white"
                    >
                      <span>{lyrics.submitterName}</span>
                      <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                  ) : (
                    <span className="font-semibold text-white/75">{lyrics.submitterName}</span>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              <span>{t("lyricsProvidedBy")}</span>
              {lyrics.sourceUrl ? (
                <a
                  href={lyrics.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-white/75 underline decoration-white/25 underline-offset-2 transition hover:text-white"
                >
                  <span>{lyrics.sourceLabel}</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              ) : (
                <span className="font-semibold text-white/75">{lyrics.sourceLabel}</span>
              )}
            </>
          )}
        </div>
        {hasSyncedLyrics && isPrivileged && (
          <span className="hidden shrink-0 text-white/40 sm:inline">{t("lyricsTapToSeek")}</span>
        )}
      </div>
    );
  };

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col">
      {/* Main Full-Bleed Borderless Lyrics Viewport */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!nowPlaying.trackUri ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center text-white/60">
            <Music2 className="h-8 w-8 text-white/35" />
            <p className="text-sm font-semibold text-white/85">{t("nothingPlaying")}</p>
            <p className="max-w-xs text-xs text-white/55">{t("nothingPlayingHint")}</p>
          </div>
        ) : lyrics?.status === "loading" ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-white/65">
            <Loader2 className="h-5 w-5 animate-spin text-white/80" />
            <span>{t("lyricsLoading")}</span>
          </div>
        ) : hasSyncedLyrics ? (
          <div className="relative flex h-full flex-col">
            <div className="relative min-h-0 flex-1">
              <braccato-lyrics
                ref={lyricsElementRef}
                className={`block h-full w-full select-none overflow-y-auto ${
                  isPrivileged ? "cursor-pointer" : "cursor-default"
                }`}
                style={{
                  display: "block",
                  height: "100%",
                  overflowY: "auto",
                }}
              />

              {/* Bottom-left compact timing offset control (Apple Music floating corner button) */}
              <div className="absolute bottom-2 left-1 z-10 flex items-center">
                {offsetOpen ? (
                  <div
                    className="flex items-center gap-1 rounded-full bg-black/45 px-1.5 py-1 text-[11px] text-white/90 shadow-lg backdrop-blur-md"
                    title={t("lyricsOffsetHint")}
                  >
                    <button
                      type="button"
                      onClick={() => adjustOffset(-OFFSET_STEP_MS)}
                      disabled={offsetMs <= OFFSET_MIN_MS}
                      className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/15 disabled:opacity-35"
                      aria-label={t("lyricsOffsetEarlier")}
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={resetOffset}
                      className="tabular-nums flex items-center gap-1 rounded-full px-1.5 py-0.5 font-semibold text-white transition hover:bg-white/10"
                      title={t("lyricsOffsetReset")}
                    >
                      <span>{offsetSecondsLabel}</span>
                      {offsetMs !== 0 && <RotateCcw className="h-2.5 w-2.5 text-white/70" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => adjustOffset(OFFSET_STEP_MS)}
                      disabled={offsetMs >= OFFSET_MAX_MS}
                      className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/15 disabled:opacity-35"
                      aria-label={t("lyricsOffsetLater")}
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setOffsetOpen(false)}
                      className="flex h-6 w-6 items-center justify-center rounded-full text-white/60 transition hover:bg-white/15 hover:text-white"
                      aria-label={t("close")}
                    >
                      <Clock className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setOffsetOpen(true)}
                    aria-label={t("lyricsOffsetToggle")}
                    title={t("lyricsOffsetHint")}
                    className={`flex h-9 items-center justify-center gap-1.5 rounded-full bg-white/[0.16] text-white/90 shadow-lg backdrop-blur-md transition hover:bg-white/[0.26] active:scale-95 ${
                      offsetMs !== 0 ? "px-3 text-[11px] font-semibold tabular-nums" : "w-9"
                    }`}
                  >
                    <Clock className="h-4 w-4 shrink-0" />
                    {offsetMs !== 0 && <span>{offsetSecondsLabel}</span>}
                  </button>
                )}
              </div>

              {/* Bottom-right icon-only resume autoscroll button */}
              {autoscrollPaused && (
                <button
                  type="button"
                  onClick={handleResumeAutoscroll}
                  aria-label={t("lyricsResumeAutoscroll")}
                  title={t("lyricsResumeAutoscroll")}
                  className="absolute bottom-2 right-1 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.16] text-white/90 shadow-lg backdrop-blur-md transition hover:scale-105 hover:bg-white/[0.26] hover:text-white active:scale-95"
                >
                  <Focus className="h-4 w-4" />
                </button>
              )}
            </div>

            {renderAttribution(
              "mt-1 flex shrink-0 items-center justify-between gap-2 px-1 pt-1 text-[11px] text-white/55"
            )}
          </div>
        ) : hasPlainLyrics ? (
          <div className="apple-scroll-fade h-full overflow-y-auto px-1 py-4">
            <p className="mb-4 text-[11px] font-medium uppercase tracking-wider text-white/50">
              {t("lyricsUnsyncedNotice")}
            </p>
            <div className="space-y-3 text-xl font-bold leading-snug text-white/90 sm:text-2xl">
              {plainLines.map((line, idx) =>
                line.trim() ? (
                  <p key={idx}>{line}</p>
                ) : (
                  <div key={idx} className="h-2" />
                )
              )}
            </div>
            {renderAttribution(
              "mt-6 flex items-center justify-between gap-2 pt-3 text-[11px] text-white/55"
            )}
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-white/60">
            <Music2 className="h-8 w-8 text-white/35" />
            <p className="text-sm font-semibold text-white/85">
              {lyrics?.status === "error" ? t("lyricsError") : t("lyricsNotFound")}
            </p>
            <p className="max-w-xs text-xs text-white/55">{t("lyricsNotFoundHint")}</p>
          </div>
        )}
      </div>
    </div>
  );
});

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { detectParser, type Lyric } from "@braccato/parsers";
import "@braccato/core/element";
import "@braccato/core/styles/variables.css";
import "@braccato/core/styles/lyrics.css";
import "@braccato/core/styles/instrumental.css";
import { ExternalLink, Loader2, Music2 } from "lucide-react";
import { useT } from "../../i18n";
import { coalesceSyllablesToWords } from "../../lib/lyricsCoalesce";
import type { BraccatoLyricsElement } from "../../types/braccato";
import type { LyricsState, NowPlaying, Role } from "../../types/openjam";

interface BraccatoLyricsPanelProps {
  nowPlaying: NowPlaying;
  lyrics: LyricsState | null;
  role: Role;
  offsetMs: number;
  /** Freezes local lyric movement while awaiting server confirmation / aligned timestamps. */
  frozen?: boolean;
  /** Disables clicking lyrics to seek while a playback action is in flight or offline. */
  seekLocked?: boolean;
  onSeek?: (positionMs: number) => void;
  onTapLyrics?: () => void;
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
  --blyrics-font-size: clamp(1.75rem, 5.4vw, 2.3rem);
  font-size: var(--blyrics-font-size);
  --blyrics-line-height: 1.22;
  --blyrics-font-weight: 800;
  --blyrics-text-color: #ffffff;
  --blyrics-active-opacity: 1;
  --blyrics-inactive-opacity: 0.48;
  --blyrics-glow-color: color(display-p3 1 1 1 / 0.42);
  --blyrics-highlight-glow-radius-from: 0.65rem;
  --blyrics-padding: 0.85rem 0;
  padding: 0.85rem 0.25rem 3rem;

  /* Smooth Apple Music edge fade */
  --blyrics-fade-top: 10%;
  --blyrics-fade-bottom: 14%;

  /* Past lines fade softer than upcoming lines */
  --blyrics-line-opacity-before: 1 0.34 0.20 0.12;
  --blyrics-line-opacity-after: 1 0.68 0.54 0.42;
  --blyrics-line-blur-before: 0 1.25px 2.5px 3.5px;
  --blyrics-line-blur-after: 0 0.5px 1.25px 2.25px;
  --blyrics-line-scale: 1 0.96 0.94;
  --blyrics-line-opacity-browsing: 0.84;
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
  letter-spacing: -0.025em;
}

.blyrics--line {
  font-size: var(--blyrics-font-size) !important;
  padding-block: 0.85rem !important;
  margin-block: 0 !important;
  contain: layout style;
}

.blyrics--line.blyrics--active {
  will-change: transform, opacity;
}

.blyrics--word {
  --blyrics-word-rest-transform: translateY(1.5px);
}

.blyrics-word-highlight[data-long-word] {
  --blyrics-glow-color: color(display-p3 1 1 1 / 0.72);
  --blyrics-highlight-glow-radius-from: 0.95rem;
}

.blyrics-container {
  scrollbar-width: none;
}
.blyrics-container::-webkit-scrollbar {
  display: none;
  width: 0px;
  height: 0px;
}
`;

export const BraccatoLyricsPanel = memo(function BraccatoLyricsPanel({
  nowPlaying,
  lyrics,
  role,
  offsetMs,
  frozen = false,
  seekLocked = false,
  onSeek,
  onTapLyrics,
}: BraccatoLyricsPanelProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";
  const [autoscrollPaused, setAutoscrollPaused] = useState<boolean>(false);
  const [isScrolling, setIsScrolling] = useState<boolean>(false);

  const lyricsElementRef = useRef<BraccatoLyricsElement | null>(null);
  const plainScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef<number | null>(null);
  const nowPlayingRef = useRef(nowPlaying);
  const offsetMsRef = useRef(offsetMs);
  const onSeekRef = useRef(onSeek);
  const isPrivilegedRef = useRef(isPrivileged);
  const frozenRef = useRef(frozen);
  const seekLockedRef = useRef(seekLocked);
  const prevLyricsRef = useRef<Lyric[] | null>(null);

  nowPlayingRef.current = nowPlaying;
  offsetMsRef.current = offsetMs;
  onSeekRef.current = onSeek;
  isPrivilegedRef.current = isPrivileged;
  frozenRef.current = frozen;
  seekLockedRef.current = seekLocked;

  const userScrollActiveUntilRef = useRef<number>(0);

  const clearScrolling = () => {
    userScrollActiveUntilRef.current = 0;
    if (scrollIdleTimerRef.current !== null) {
      window.clearTimeout(scrollIdleTimerRef.current);
      scrollIdleTimerRef.current = null;
    }
    setIsScrolling(false);
  };

  const showScrollingIndicator = () => {
    setIsScrolling(true);
    if (scrollIdleTimerRef.current !== null) {
      window.clearTimeout(scrollIdleTimerRef.current);
    }
    scrollIdleTimerRef.current = window.setTimeout(() => {
      scrollIdleTimerRef.current = null;
      setIsScrolling(false);
    }, 550);
  };

  const markScrolling = () => {
    userScrollActiveUntilRef.current = Date.now() + 650;
    showScrollingIndicator();
  };

  useEffect(() => {
    return () => {
      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
      }
    };
  }, []);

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
      clearScrolling();
      el.lyrics = parsedLyrics;
      if (parsedLyrics && parsedLyrics.length > 0) {
        const snapToLive = () => {
          const target = lyricsElementRef.current;
          if (!target) return;
          target.currentTime = computeTimeSec();
          target.playing = !frozenRef.current && nowPlayingRef.current.isPlaying;
        };
        snapToLive();
        postLoadRaf = window.requestAnimationFrame(snapToLive);
      }
    }
    return () => {
      if (postLoadRaf !== null) window.cancelAnimationFrame(postLoadRaf);
    };
  }, [parsedLyrics]);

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
        const minDeltaSec = lyrics?.syncType === "word" ? 0.04 : 0.15;
        if (Math.abs(timeSec - lastTimeSec) >= minDeltaSec || el.playing !== playing) {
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

    const freezeInPlace = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      const target = lyricsElementRef.current;
      if (target) {
        target.playing = false;
      }
    };

    if (frozen) {
      freezeInPlace();
    } else if (nowPlaying.isPlaying && !document.hidden) {
      start();
    } else {
      stop();
    }

    const onVisibility = () => {
      if (document.hidden || frozenRef.current) freezeInPlace();
      else if (nowPlayingRef.current.isPlaying) start();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const el = lyricsElementRef.current;
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (el.offsetParent !== null && !frozenRef.current) {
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
    frozen,
    nowPlaying.isPlaying,
    nowPlaying.positionMs,
    nowPlaying.durationMs,
    nowPlaying.updatedAt,
    nowPlaying.syncedAtLocalMs,
    offsetMs,
    lyrics?.syncType,
  ]);

  useEffect(() => {
    const el = lyricsElementRef.current;
    if (!el || !hasSyncedLyrics) return;

    const handleLineClick = (event: Event) => {
      setAutoscrollPaused(false);
      if (!isPrivilegedRef.current || !onSeekRef.current || seekLockedRef.current) return;
      const detail = (event as CustomEvent<{ timeS?: number }>).detail;
      if (typeof detail?.timeS === "number") {
        const targetMs = Math.max(0, Math.round(detail.timeS * 1000 + offsetMsRef.current));
        onSeekRef.current(targetMs);
      }
    };

    const markUserScrolled = () => {
      el.renderer?.noteUserScroll();
      setAutoscrollPaused(true);
      markScrolling();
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

    const handleScrollEvent = () => {
      // Only show scrollbar during an active user-initiated scroll gesture without
      // extending the user-scroll window on Braccato's programmatic autoscroll ticks.
      if (Date.now() <= userScrollActiveUntilRef.current) {
        showScrollingIndicator();
      }
    };

    el.addEventListener("braccato:line-click", handleLineClick);
    el.addEventListener("wheel", markUserScrolled, { passive: true });
    el.addEventListener("touchmove", markUserScrolled, { passive: true });
    el.addEventListener("scroll", handleScrollEvent, { passive: true });
    el.addEventListener("keydown", handleKeyDown);
    return () => {
      el.removeEventListener("braccato:line-click", handleLineClick);
      el.removeEventListener("wheel", markUserScrolled);
      el.removeEventListener("touchmove", markUserScrolled);
      el.removeEventListener("scroll", handleScrollEvent);
      el.removeEventListener("keydown", handleKeyDown);
    };
  }, [hasSyncedLyrics]);

  const handleResumeAutoscroll = () => {
    const el = lyricsElementRef.current;
    setAutoscrollPaused(false);
    clearScrolling();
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

  /**
   * Uniform attribution format across all providers:
   *   Lyrics from [Provider](link)  (plus " · submitted by [curator](link)" for Unison)
   */
  const renderAttribution = () => {
    if (!lyrics?.sourceLabel) return null;
    return (
      <div
        className="flex shrink-0 items-center justify-between gap-2 px-1 pt-2 text-xs text-white/65"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span>{t("lyricsFrom")}</span>
          {lyrics.sourceUrl ? (
            <a
              href={lyrics.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-white/85 underline decoration-white/30 underline-offset-2 transition hover:text-white"
            >
              <span>{lyrics.sourceLabel}</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          ) : (
            <span className="font-semibold text-white/85">{lyrics.sourceLabel}</span>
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
                  className="inline-flex items-center gap-1 font-semibold text-white/85 underline decoration-white/30 underline-offset-2 transition hover:text-white"
                >
                  <span>{lyrics.submitterName}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="font-semibold text-white/85">{lyrics.submitterName}</span>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col"
      onClick={onTapLyrics}
    >
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!nowPlaying.trackUri ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center text-white/65">
            <Music2 className="h-9 w-9 text-white/35" />
            <p className="text-base font-semibold text-white/85">{t("nothingPlaying")}</p>
            <p className="max-w-xs text-sm text-white/60">{t("nothingPlayingHint")}</p>
          </div>
        ) : lyrics?.status === "loading" ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-base text-white/70">
            <Loader2 className="h-6 w-6 animate-spin text-white/85" />
            <span>{t("lyricsLoading")}</span>
          </div>
        ) : hasSyncedLyrics ? (
          <div className="relative flex h-full flex-col">
            <div className="relative min-h-0 flex-1">
              <braccato-lyrics
                ref={lyricsElementRef}
                className={`lyrics-scroll-auto block h-full w-full select-none overflow-y-auto ${
                  isScrolling ? "is-scrolling" : ""
                } ${isPrivileged && !seekLocked ? "cursor-pointer" : "cursor-default"}`}
                style={{
                  display: "block",
                  height: "100%",
                  overflowY: "auto",
                }}
              />

              {/* Icon-only resume autoscroll button pinned at top center */}
              <AnimatePresence>
                {autoscrollPaused && (
                  <motion.button
                    key="resume-autoscroll"
                    type="button"
                    initial={{ opacity: 0, y: -8, scale: 0.9 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -8, scale: 0.9 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleResumeAutoscroll();
                    }}
                    aria-label={t("lyricsResumeAutoscroll")}
                    title={t("lyricsResumeAutoscroll")}
                    className="absolute left-1/2 top-2.5 z-20 flex h-10 w-10 -translate-x-1/2 items-center justify-center rounded-full border border-white/20 bg-neutral-900/75 text-white shadow-lg transition hover:scale-105 hover:bg-neutral-800/85 active:scale-95"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-5 w-5"
                      aria-hidden="true"
                    >
                      <line x1="3" y1="12" x2="21" y2="12" />
                      <polyline points="8 6 12 10 16 6" />
                      <line x1="12" y1="2" x2="12" y2="10" />
                      <polyline points="8 18 12 14 16 18" />
                      <line x1="12" y1="22" x2="12" y2="14" />
                    </svg>
                  </motion.button>
                )}
              </AnimatePresence>
            </div>

            {renderAttribution()}
          </div>
        ) : hasPlainLyrics ? (
          <div
            ref={plainScrollRef}
            onScroll={markScrolling}
            className={`apple-scroll-fade lyrics-scroll-auto h-full overflow-y-auto px-1 py-3 ${
              isScrolling ? "is-scrolling" : ""
            }`}
          >
            <p className="mb-3 text-xs font-medium uppercase tracking-wider text-white/55">
              {t("lyricsUnsyncedNotice")}
            </p>
            <div className="space-y-3.5 text-2xl font-bold leading-snug text-white/95 sm:text-3xl">
              {plainLines.map((line, idx) =>
                line.trim() ? (
                  <p key={idx}>{line}</p>
                ) : (
                  <div key={idx} className="h-2.5" />
                )
              )}
            </div>
            <div className="mt-5">{renderAttribution()}</div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center text-white/65">
            <Music2 className="h-9 w-9 text-white/35" />
            <p className="text-base font-semibold text-white/85">
              {lyrics?.status === "error" ? t("lyricsError") : t("lyricsNotFound")}
            </p>
            <p className="max-w-xs text-sm text-white/60">{t("lyricsNotFoundHint")}</p>
          </div>
        )}
      </div>
    </div>
  );
});

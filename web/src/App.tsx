import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Ban, Loader2, LogOut, QrCode, UserMinus, Users, WifiOff } from "lucide-react";
import { AmbientBackdrop } from "./components/glass/AmbientBackdrop";
import { GlassButton, GlassCard } from "./components/glass/GlassCard";
import { NumericCodePad } from "./components/join/NumericCodePad";
import { BraccatoLyricsPanel } from "./components/room/BraccatoLyricsPanel";
import { HostControlDrawer } from "./components/room/HostControlDrawer";
import { MiniPlayerHeader, NowPlayingArtwork, type LyricsOffsetProps } from "./components/room/NowPlayingHero";
import { PlayerDock, type PlayerViewMode } from "./components/room/PlayerDock";
import { MembersModal } from "./components/room/MembersModal";
import { QrShareModal } from "./components/room/QrShareModal";
import { QueueDrawer } from "./components/room/QueueDrawer";
import { useT } from "./i18n";
import {
  ApiError,
  clearStoredSession,
  HostClient,
  loadStoredSession,
  parseHashDeepLink,
  resolveRoomCode,
  saveStoredSession,
} from "./lib/hostClient";
import type {
  BanRecord,
  ConnectionStatus,
  Member,
  MemberRemovedPayload,
  NowPlaying,
  Permissions,
  QueueItem,
  QueuePayload,
  RoomSnapshot,
  StoredSession,
  TrackResult,
} from "./types/openjam";

interface ClockSyncState {
  /** Estimated (serverTimeMs - localDateNowMs) in milliseconds. */
  offsetMs: number;
  bestRttMs: number;
  samples: number;
}

function projectLivePositionMs(np: NowPlaying, nowLocalMs: number): number {
  let pos = Math.max(0, np.positionMs);
  if (np.isPlaying) {
    const anchorMs = np.syncedAtLocalMs ?? np.updatedAt;
    pos += Math.max(0, nowLocalMs - anchorMs);
  }
  return np.durationMs > 0 ? Math.min(np.durationMs, pos) : pos;
}

function sameSkipVotes(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeQueueSegments(items: QueueItem[]): QueueItem[] {
  const locked = items.filter((i) => i.status === "locked" || i.status === "dispatched");
  const queued = items.filter((i) => i.status === "queued");
  const pending = items.filter((i) => i.status === "pending_approval");
  return [...locked, ...queued, ...pending];
}

const LYRICS_OFFSET_STORAGE_KEY = "openjam_lyrics_offset_ms";
const LYRICS_OFFSET_MIN_MS = -5000;
const LYRICS_OFFSET_MAX_MS = 5000;
const LYRICS_OFFSET_STEP_MS = 100;

function loadSavedLyricsOffsetMs(): number {
  try {
    const raw = localStorage.getItem(LYRICS_OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const num = Number(raw);
    if (!Number.isFinite(num)) return 0;
    return Math.max(LYRICS_OFFSET_MIN_MS, Math.min(LYRICS_OFFSET_MAX_MS, Math.round(num)));
  } catch {
    return 0;
  }
}

function saveLyricsOffsetMs(ms: number): void {
  try {
    localStorage.setItem(LYRICS_OFFSET_STORAGE_KEY, String(ms));
  } catch {
    // ignore storage quota errors
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

export function App() {
  const { t, locale, setLocale } = useT();
  const [session, setSession] = useState<StoredSession | null>(() => {
    const stored = loadStoredSession();
    if (!stored) return null;
    const link = parseHashDeepLink();
    const switchingCode = Boolean(link.code && link.code !== stored.code);
    const switchingTunnel = Boolean(link.tunnelUrl && link.tunnelUrl !== stored.tunnelUrl);
    if (switchingCode || switchingTunnel) {
      if (stored.displayName) {
        try {
          if (!localStorage.getItem("openjam_display_name")) {
            localStorage.setItem("openjam_display_name", stored.displayName);
          }
        } catch {
          // ignore
        }
      }
      clearStoredSession();
      return null;
    }
    return stored;
  });
  const [initialCode, setInitialCode] = useState<string>("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>("connecting");
  const [activeMode, setActiveMode] = useState<PlayerViewMode>("artwork");
  const [hostDrawerOpen, setHostDrawerOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [bans, setBans] = useState<BanRecord[]>([]);
  const [removedNotice, setRemovedNotice] = useState<MemberRemovedPayload | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [playbackPending, setPlaybackPending] = useState<boolean>(false);
  const [queuePending, setQueuePending] = useState<boolean>(false);
  const [lyricsFrozen, setLyricsFrozen] = useState<boolean>(false);

  const clientRef = useRef<HostClient | null>(null);
  const snapshotRef = useRef<RoomSnapshot | null>(null);
  const sessionRef = useRef<StoredSession | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastReResolveAtRef = useRef<number>(0);
  const rejoiningRef = useRef<boolean>(false);
  const removedByModerationRef = useRef<boolean>(false);
  const clockSyncRef = useRef<ClockSyncState | null>(null);
  const syncTimersRef = useRef<number[]>([]);
  const syncInFlightRef = useRef<boolean>(false);
  const lastBurstTrackRef = useRef<string | null>(null);
  const playbackPendingRef = useRef<boolean>(false);
  const queuePendingRef = useRef<boolean>(false);
  const stabilityRef = useRef<{
    awaitingStable: boolean;
    lastSample: { trackUri: string; positionMs: number; localMs: number } | null;
  }>({ awaitingStable: false, lastSample: null });
  const stabilityTimerRef = useRef<number | null>(null);

  snapshotRef.current = snapshot;
  sessionRef.current = session;

  const updateClockOffset = useCallback(
    (serverTimeMs: number, midpointLocalMs: number, rttMs: number) => {
      if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) return;
      const sampleOffset = serverTimeMs - midpointLocalMs;
      const prev = clockSyncRef.current;
      if (!prev) {
        clockSyncRef.current = {
          offsetMs: sampleOffset,
          bestRttMs: Math.max(10, rttMs),
          samples: 1,
        };
        return;
      }
      // Accept immediately on large clock jump, otherwise ignore high-jitter spikes.
      if (Math.abs(sampleOffset - prev.offsetMs) > 500) {
        clockSyncRef.current = {
          offsetMs: sampleOffset,
          bestRttMs: Math.max(10, rttMs),
          samples: prev.samples + 1,
        };
        return;
      }
      if (rttMs > prev.bestRttMs * 2.2 && prev.samples >= 2) {
        return;
      }
      const alpha = rttMs <= prev.bestRttMs ? 0.5 : 0.25;
      clockSyncRef.current = {
        offsetMs: prev.offsetMs + (sampleOffset - prev.offsetMs) * alpha,
        bestRttMs: Math.max(10, Math.min(prev.bestRttMs * 1.05, rttMs)),
        samples: prev.samples + 1,
      };
    },
    []
  );

  const anchorNowPlaying = useCallback(
    (np: NowPlaying, serverTimeMs?: number, midpointLocalMs?: number): NowPlaying => {
      const serverRef = serverTimeMs ?? np.serverTimeMs ?? np.updatedAt;
      let syncedAtLocalMs: number;
      if (midpointLocalMs !== undefined) {
        // Direct RTT-measured HTTP response: map np.updatedAt relative to the midpoint.
        syncedAtLocalMs = midpointLocalMs - (serverRef - np.updatedAt);
      } else if (clockSyncRef.current) {
        // Push frame (WS/SSE): convert host timestamp to client clock using calibrated offset.
        syncedAtLocalMs = np.updatedAt - clockSyncRef.current.offsetMs;
      } else {
        // Fallback before first /api/sync completes: server projects positionMs to serverRef.
        const ageMs = Math.max(0, serverRef - np.updatedAt);
        syncedAtLocalMs = Date.now() - ageMs;
      }
      return { ...np, syncedAtLocalMs };
    },
    []
  );

  const clearSyncTimers = useCallback(() => {
    for (const id of syncTimersRef.current) {
      window.clearTimeout(id);
    }
    syncTimersRef.current = [];
    if (stabilityTimerRef.current !== null) {
      window.clearTimeout(stabilityTimerRef.current);
      stabilityTimerRef.current = null;
    }
  }, []);

  const beginLyricsFreeze = useCallback(() => {
    stabilityRef.current = { awaitingStable: true, lastSample: null };
    setLyricsFrozen(true);
  }, []);

  const performHostSyncRef = useRef<(triggerRefresh?: boolean) => Promise<void>>(async () => {});

  const scheduleStabilityCheck = useCallback((delayMs: number) => {
    if (stabilityTimerRef.current !== null) {
      window.clearTimeout(stabilityTimerRef.current);
    }
    stabilityTimerRef.current = window.setTimeout(() => {
      stabilityTimerRef.current = null;
      if (stabilityRef.current.awaitingStable) {
        void performHostSyncRef.current(true);
      }
    }, delayMs);
  }, []);

  const evaluateStabilitySample = useCallback(
    (anchored: NowPlaying) => {
      const sampleLocalMs = anchored.syncedAtLocalMs ?? Date.now();
      if (!anchored.isPlaying || !anchored.trackUri) {
        stabilityRef.current = { awaitingStable: false, lastSample: null };
        setLyricsFrozen(false);
        return;
      }

      const currentSample = {
        trackUri: anchored.trackUri,
        positionMs: anchored.positionMs,
        localMs: sampleLocalMs,
      };

      if (!stabilityRef.current.awaitingStable) {
        stabilityRef.current.lastSample = currentSample;
        return;
      }

      const prev = stabilityRef.current.lastSample;
      if (!prev || prev.trackUri !== currentSample.trackUri) {
        // Sample #1 after freeze: wait for a second server timestamp whose delta aligns.
        stabilityRef.current.lastSample = currentSample;
        setLyricsFrozen(true);
        scheduleStabilityCheck(550);
        return;
      }

      const dtLocal = currentSample.localMs - prev.localMs;
      if (dtLocal < 150) {
        // Too close to the previous frame to measure playback rate; wait for next sample.
        setLyricsFrozen(true);
        scheduleStabilityCheck(500);
        return;
      }

      const dtPos = currentSample.positionMs - prev.positionMs;
      const alignmentErrorMs = Math.abs(dtPos - dtLocal);
      if (alignmentErrorMs <= 450) {
        // Two consecutive server timestamps align within tolerance -> safe to resume lyrics.
        stabilityRef.current = { awaitingStable: false, lastSample: currentSample };
        setLyricsFrozen(false);
      } else {
        // Delta did not align (still settling or jittery) -> keep frozen and re-check.
        stabilityRef.current.lastSample = currentSample;
        setLyricsFrozen(true);
        scheduleStabilityCheck(650);
      }
    },
    [scheduleStabilityCheck]
  );

  const performHostSync = useCallback(
    async (triggerRefresh = false) => {
      const client = clientRef.current;
      if (!client || syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      try {
        const { data, rttMs, midpointLocalMs } = await client.getSync(triggerRefresh);
        if (clientRef.current !== client) return;
        updateClockOffset(data.serverTimeMs, midpointLocalMs, rttMs);
        const anchored = anchorNowPlaying(data.nowPlaying, data.serverTimeMs, midpointLocalMs);
        const wasAwaitingStable = stabilityRef.current.awaitingStable;
        evaluateStabilitySample(anchored);
        const nowLocal = Date.now();
        setSnapshot((prev) => {
          if (!prev) return prev;
          const cur = prev.nowPlaying;
          const metadataChanged =
            cur.trackUri !== anchored.trackUri ||
            cur.isPlaying !== anchored.isPlaying ||
            cur.durationMs !== anchored.durationMs ||
            cur.title !== anchored.title ||
            cur.artist !== anchored.artist ||
            cur.albumArtUrl !== anchored.albumArtUrl ||
            cur.volumePercent !== anchored.volumePercent ||
            !sameSkipVotes(cur.skipVotes, anchored.skipVotes);
          const curLive = projectLivePositionMs(cur, nowLocal);
          const nextLive = projectLivePositionMs(anchored, nowLocal);
          const driftMs = Math.abs(nextLive - curLive);
          if (!wasAwaitingStable && !metadataChanged && driftMs < 120) {
            return prev;
          }
          return { ...prev, nowPlaying: anchored };
        });
      } catch {
        // Best-effort sync; WS/SSE and subsequent syncs will recover.
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [anchorNowPlaying, evaluateStabilitySample, updateClockOffset]
  );
  performHostSyncRef.current = performHostSync;

  const scheduleSyncBurst = useCallback(
    (delaysMs: number[], triggerRefresh = false) => {
      clearSyncTimers();
      syncTimersRef.current = delaysMs.map((delay, idx) =>
        window.setTimeout(() => {
          void performHostSync(triggerRefresh && idx < 2);
        }, delay)
      );
    },
    [clearSyncTimers, performHostSync]
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const applyQueuePayload = useCallback((payload?: QueuePayload) => {
    if (!payload) return;
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            queue: payload.items,
            queueRevision: payload.revision,
            lockedItemId: payload.lockedItemId,
            autoplayPreview: payload.autoplayPreview,
          }
        : prev
    );
  }, []);

  const handleLeave = useCallback(() => {
    clearStoredSession();
    setSession(null);
    setSnapshot(null);
    setBans([]);
    setConnStatus("connecting");
    window.history.replaceState(null, "", "/");
  }, []);

  const handleAuthExpired = useCallback(async (expiredSession: StoredSession) => {
    if (rejoiningRef.current || removedByModerationRef.current) return;
    rejoiningRef.current = true;
    try {
      if (expiredSession.code) {
        showToast(t("rejoiningRoom"));
        const latestTunnelUrl = await resolveRoomCode(expiredSession.code);
        const freshClient = new HostClient(latestTunnelUrl);
        const joined = await freshClient.join(
          expiredSession.displayName || t("unknownGuest")
        );
        const next: StoredSession = {
          code: expiredSession.code,
          tunnelUrl: latestTunnelUrl,
          memberId: joined.memberId,
          displayName: expiredSession.displayName,
          role: joined.role,
          token: joined.token,
        };
        saveStoredSession(next);
        setSession(next);
        return;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.body?.code === "PERMABANNED") {
        clearStoredSession();
        setSession(null);
        setSnapshot(null);
        setBans([]);
        setRemovedNotice({
          action: "ban",
          reason: typeof err.body.reason === "string" ? err.body.reason : "",
        });
        window.history.replaceState(null, "", "/");
        return;
      }
      // Room ended, host offline, or user banned -> fall through to clean exit
    } finally {
      rejoiningRef.current = false;
    }

    clearStoredSession();
    setSession(null);
    setSnapshot(null);
    setInitialCode(expiredSession.code ?? "");
    setJoinError(t("sessionExpired"));
    window.history.replaceState(null, "", "/");
  }, [showToast, t]);

  // Handle URL hash deep links (#c=482915, #h=<slug>, or #local=<port>) on load and hashchange.
  // Clicking a link to a different room automatically leaves the previous room and joins the new one.
  const joinByCodeRef = useRef<(code: string, displayName: string) => Promise<void>>(
    async () => {}
  );

  useEffect(() => {
    const applyDeepLink = () => {
      const link = parseHashDeepLink();
      const cur = sessionRef.current;

      const getSavedDisplayName = (): string => {
        if (cur?.displayName?.trim()) return cur.displayName.trim();
        try {
          return localStorage.getItem("openjam_display_name")?.trim() || "";
        } catch {
          return "";
        }
      };

      if (link.code) {
        if (cur && cur.code === link.code) return;
        const savedName = getSavedDisplayName();
        if (cur) {
          clearStoredSession();
          setSession(null);
          setSnapshot(null);
          setConnStatus("connecting");
        }
        setInitialCode(link.code);
        if (savedName) {
          void joinByCodeRef.current(link.code, savedName);
        }
      } else if (link.tunnelUrl) {
        if (cur && cur.tunnelUrl === link.tunnelUrl) return;
        const savedName = getSavedDisplayName() || t("unknownGuest");
        if (cur) {
          clearStoredSession();
          setSession(null);
          setSnapshot(null);
          setConnStatus("connecting");
        }
        void (async () => {
          setJoining(true);
          setJoinError(null);
          try {
            const client = new HostClient(link.tunnelUrl!);
            const joined = await client.join(savedName);
            const next: StoredSession = {
              code: null,
              tunnelUrl: link.tunnelUrl!,
              memberId: joined.memberId,
              displayName: savedName,
              role: joined.role,
              token: joined.token,
            };
            saveStoredSession(next);
            setSession(next);
          } catch (err) {
            if (err instanceof ApiError && err.status === 403 && err.body?.code === "PERMABANNED") {
              setRemovedNotice({
                action: "ban",
                reason: typeof err.body.reason === "string" ? err.body.reason : "",
              });
            } else {
              setJoinError(t("errConnectionFailed"));
            }
          } finally {
            setJoining(false);
          }
        })();
      }
    };

    applyDeepLink();
    window.addEventListener("hashchange", applyDeepLink);
    return () => window.removeEventListener("hashchange", applyDeepLink);
  }, [t]);

  // Subscribe to WS/SSE when a session is active
  useEffect(() => {
    if (!session) {
      clientRef.current = null;
      setSnapshot(null);
      return;
    }

    const client = new HostClient(session.tunnelUrl, session.token);
    clientRef.current = client;
    let cancelled = false;

    removedByModerationRef.current = false;
    clockSyncRef.current = null;
    lastBurstTrackRef.current = null;

    const snapT0 = Date.now();
    void client
      .getSnapshot()
      .then((snap) => {
        if (cancelled) return;
        const snapT1 = Date.now();
        const rttMs = Math.max(0, snapT1 - snapT0);
        const midpoint = snapT0 + rttMs / 2;
        if (snap.serverTimeMs) {
          updateClockOffset(snap.serverTimeMs, midpoint, rttMs);
        }
        const anchoredNp = anchorNowPlaying(snap.nowPlaying, snap.serverTimeMs, midpoint);
        lastBurstTrackRef.current = anchoredNp.trackUri;
        setSnapshot((prev) => prev ?? { ...snap, nowPlaying: anchoredNp });
        scheduleSyncBurst([350, 1800], false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          void handleAuthExpired(session);
        }
      });

    const unsubscribe = client.subscribe({
      onStatusChange: (nextStatus) => {
        setConnStatus(nextStatus);
        if (nextStatus !== "connected") {
          beginLyricsFreeze();
        }
      },
      onAuthExpired: () => {
        if (!cancelled) void handleAuthExpired(session);
      },
      onSnapshot: (snap) => {
        const prevTrack = snapshotRef.current?.nowPlaying.trackUri ?? null;
        const anchoredNp = anchorNowPlaying(snap.nowPlaying, snap.serverTimeMs);
        if (anchoredNp.isPlaying && (!clockSyncRef.current || prevTrack !== anchoredNp.trackUri)) {
          beginLyricsFreeze();
        }
        evaluateStabilitySample(anchoredNp);
        setSnapshot({ ...snap, nowPlaying: anchoredNp });
        const self = snap.members[session.memberId];
        if (self && self.role !== session.role) {
          const updated = { ...session, role: self.role };
          saveStoredSession(updated);
          setSession(updated);
        }
        if (!clockSyncRef.current || prevTrack !== anchoredNp.trackUri) {
          lastBurstTrackRef.current = anchoredNp.trackUri;
          scheduleSyncBurst([550, 1600, 3200], prevTrack !== null && prevTrack !== anchoredNp.trackUri);
        }
      },
      onNowPlaying: (np) => {
        const prevNp = snapshotRef.current?.nowPlaying;
        const anchoredNp = anchorNowPlaying(np, np.serverTimeMs);
        const nowLocal = Date.now();
        const trackChanged = prevNp ? prevNp.trackUri !== anchoredNp.trackUri : false;
        const resumed = prevNp ? !prevNp.isPlaying && anchoredNp.isPlaying : false;
        const jumped =
          prevNp && !trackChanged
            ? Math.abs(
                projectLivePositionMs(anchoredNp, nowLocal) -
                  projectLivePositionMs(prevNp, nowLocal)
              ) >= 1000
            : false;

        if ((trackChanged || resumed || jumped) && anchoredNp.isPlaying && !stabilityRef.current.awaitingStable) {
          beginLyricsFreeze();
        }
        evaluateStabilitySample(anchoredNp);
        setSnapshot((prev) => (prev ? { ...prev, nowPlaying: anchoredNp } : prev));

        if (trackChanged) {
          lastBurstTrackRef.current = anchoredNp.trackUri;
          scheduleSyncBurst([600, 1600, 3400], true);
        } else if (resumed || jumped) {
          scheduleSyncBurst([550, 1500], true);
        }
      },
      onLyricsUpdated: (lyrics) =>
        setSnapshot((prev) => (prev ? { ...prev, lyrics } : prev)),
      onQueueUpdated: applyQueuePayload,
      onPermissionsUpdated: (permissions) =>
        setSnapshot((prev) => (prev ? { ...prev, permissions } : prev)),
      onMembersUpdated: (members) => {
        setSnapshot((prev) => (prev ? { ...prev, members } : prev));
        const self = members[session.memberId];
        if (self && self.role !== session.role) {
          const updated = { ...session, role: self.role };
          saveStoredSession(updated);
          setSession(updated);
        }
      },
      onDeviceUpdated: (device) =>
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                activeDeviceId: device.activeDeviceId,
                activeDeviceName: device.activeDeviceName,
              }
            : prev
        ),
      onHostTransferred: (payload) => {
        showToast(`${t("toastHostTransferred")}: ${payload.newHostName}`);
      },
      onHostMigrated: (payload) => {
        if (!payload.tunnelUrl || payload.tunnelUrl === session.tunnelUrl) return;
        const migrated: StoredSession = {
          ...session,
          tunnelUrl: payload.tunnelUrl,
          code: payload.roomCode ?? session.code,
        };
        saveStoredSession(migrated);
        setSession(migrated);
        showToast(t("toastHostMigrated"));
      },
      onMemberRemoved: (payload) => {
        removedByModerationRef.current = true;
        clearStoredSession();
        setHostDrawerOpen(false);
        setQrOpen(false);
        setMembersOpen(false);
        setBans([]);
        setSession(null);
        setSnapshot(null);
        setConnStatus("connecting");
        setRemovedNotice(payload);
        window.history.replaceState(null, "", "/");
      },
      onBansUpdated: (nextBans) => {
        setBans(nextBans);
      },
    });

    const onVisibilityChange = () => {
      if (!document.hidden && !cancelled) {
        void performHostSync(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const driftInterval = window.setInterval(() => {
      if (!cancelled && !document.hidden && snapshotRef.current?.nowPlaying.isPlaying) {
        void performHostSync(false);
      }
    }, 15_000);

    return () => {
      cancelled = true;
      clearSyncTimers();
      window.clearInterval(driftInterval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribe();
    };
  }, [
    session?.tunnelUrl,
    session?.token,
    session?.memberId,
    anchorNowPlaying,
    applyQueuePayload,
    beginLyricsFreeze,
    clearSyncTimers,
    evaluateStabilitySample,
    handleAuthExpired,
    performHostSync,
    scheduleSyncBurst,
    showToast,
    t,
    updateClockOffset,
  ]);

  // Fallback seamless migration: if the current host drops offline, re-resolve roomCode via broker.
  useEffect(() => {
    if (connStatus !== "offline" || !session?.code) return;
    const now = Date.now();
    if (now - lastReResolveAtRef.current < 10_000) return;
    lastReResolveAtRef.current = now;

    void resolveRoomCode(session.code)
      .then((latestTunnelUrl) => {
        if (latestTunnelUrl && latestTunnelUrl !== session.tunnelUrl) {
          const migrated: StoredSession = {
            ...session,
            tunnelUrl: latestTunnelUrl,
          };
          saveStoredSession(migrated);
          setSession(migrated);
          showToast(t("toastHostMigrated"));
        }
      })
      .catch(() => {
        // Room truly offline or ended
      });
  }, [connStatus, session, showToast, t]);

  const handleJoinByCode = async (code: string, displayName: string) => {
    const clean = code.replace(/\D/g, "");
    if (clean.length !== 6) {
      setJoinError(t("errInvalidCode"));
      return;
    }
    setJoining(true);
    setJoinError(null);
    let tunnelUrl: string;
    try {
      tunnelUrl = await resolveRoomCode(clean);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) setJoinError(t("errRoomNotFound"));
        else if (err.status === 429) setJoinError(t("errRateLimited"));
        else setJoinError(t("errConnectionFailed"));
      } else {
        setJoinError(t("errConnectionFailed"));
      }
      setJoining(false);
      return;
    }
    try {
      const client = new HostClient(tunnelUrl);
      const joined = await client.join(displayName);
      const next: StoredSession = {
        code: clean,
        tunnelUrl,
        memberId: joined.memberId,
        displayName,
        role: joined.role,
        token: joined.token,
      };
      saveStoredSession(next);
      setSession(next);
      window.history.replaceState(null, "", `/#c=${clean}`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 403 && err.body?.code === "PERMABANNED") {
          setRemovedNotice({
            action: "ban",
            reason: typeof err.body.reason === "string" ? err.body.reason : "",
          });
        } else if (err.status === 429) {
          setJoinError(t("errRateLimited"));
        } else {
          setJoinError(t("errConnectionFailed"));
        }
      } else {
        setJoinError(t("errConnectionFailed"));
      }
    } finally {
      setJoining(false);
    }
  };

  joinByCodeRef.current = handleJoinByCode;

  const handleSearch = useCallback(async (q: string, signal?: AbortSignal) => {
    if (!clientRef.current) return [];
    return clientRef.current.search(q, signal);
  }, []);

  const handleEnqueue = useCallback(
    async (track: TrackResult) => {
      if (!clientRef.current || queuePendingRef.current) return;
      const curSnap = snapshotRef.current;
      const curSession = sessionRef.current;
      const privileged = curSession?.role === "host" || curSession?.role === "cohost";
      const expectedStatus =
        curSnap?.permissions.requireApproval && !privileged ? "pending_approval" : "queued";

      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.addToQueue(track);
        applyQueuePayload(res.queue);
        showToast(
          expectedStatus === "pending_approval"
            ? t("toastTrackPending")
            : t("toastTrackQueued")
        );
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
        throw err;
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleVerifyPin = useCallback(
    async (pin: string) => {
      if (!clientRef.current || !session) return;
      const res = await clientRef.current.verifyHostPin(pin, session.memberId);
      clientRef.current.setToken(res.token);
      const updated: StoredSession = {
        ...session,
        memberId: res.memberId,
        role: res.role,
        token: res.token,
      };
      saveStoredSession(updated);
      setSession(updated);
      showToast(t("toastHostUnlocked"));
    },
    [session, showToast, t]
  );

  const handlePlaybackAction = useCallback(
    async (
      action: "play" | "pause" | "next" | "prev" | "seek" | "volume",
      payload?: { positionMs?: number; volumePercent?: number }
    ) => {
      if (!clientRef.current || playbackPendingRef.current) return;
      playbackPendingRef.current = true;
      setPlaybackPending(true);

      const affectsTimeline = action !== "volume";
      if (affectsTimeline) {
        beginLyricsFreeze();
      }

      try {
        const res = await clientRef.current.playbackAction(action, payload);
        // Do not feed slow Spotify-API POST RTT into clockSyncRef; anchor with calibrated offset.
        if (res.nowPlaying && action !== "next" && action !== "prev") {
          const anchored = anchorNowPlaying(res.nowPlaying, res.serverTimeMs);
          if (affectsTimeline) {
            evaluateStabilitySample(anchored);
          }
          setSnapshot((prev) => (prev ? { ...prev, nowPlaying: anchored } : prev));
        }
        if (action === "next" || action === "prev") {
          scheduleSyncBurst([600, 1600, 3200], true);
        } else if (action === "seek" || action === "play") {
          scheduleSyncBurst([550, 1400], true);
        }
      } catch (err) {
        if (affectsTimeline) {
          // Re-verify live server position so lyrics unfreeze cleanly on error.
          scheduleSyncBurst([350, 1100], true);
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        playbackPendingRef.current = false;
        setPlaybackPending(false);
      }
    },
    [anchorNowPlaying, beginLyricsFreeze, evaluateStabilitySample, scheduleSyncBurst, showToast, t]
  );

  const handleVoteSkip = useCallback(async () => {
    if (!clientRef.current || playbackPendingRef.current) return;
    playbackPendingRef.current = true;
    setPlaybackPending(true);
    try {
      const res = await clientRef.current.voteSkip();
      if (res.skipped) {
        beginLyricsFreeze();
        showToast(t("toastSkipped"));
        scheduleSyncBurst([600, 1600, 3200], true);
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
    } finally {
      playbackPendingRef.current = false;
      setPlaybackPending(false);
    }
  }, [beginLyricsFreeze, scheduleSyncBurst, showToast, t]);

  const handleApprove = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || queuePendingRef.current || itemId.startsWith("opt-")) return;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.approveQueueItem(itemId);
        applyQueuePayload(res.queue);
        showToast(t("toastTrackApproved"));
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleReject = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || queuePendingRef.current || itemId.startsWith("opt-")) return;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "reject");
        applyQueuePayload(res.queue);
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleRemove = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || queuePendingRef.current || itemId.startsWith("opt-")) return;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.removeQueueItem(itemId);
        applyQueuePayload(res.queue);
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handlePlayNext = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || queuePendingRef.current || itemId.startsWith("opt-")) return;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "play_next");
        applyQueuePayload(res.queue);
        showToast(t("toastTrackMovedNext"));
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleMove = useCallback(
    async (itemId: string, targetIndex: number) => {
      if (!clientRef.current || queuePendingRef.current || itemId.startsWith("opt-")) return;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "move", targetIndex);
        applyQueuePayload(res.queue);
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleClearQueue = useCallback(async () => {
    if (!clientRef.current || queuePendingRef.current) return;
    queuePendingRef.current = true;
    setQueuePending(true);
    try {
      const res = await clientRef.current.clearQueue(false);
      applyQueuePayload(res.queue);
      showToast(t("toastQueueCleared"));
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
    } finally {
      queuePendingRef.current = false;
      setQueuePending(false);
    }
  }, [applyQueuePayload, showToast, t]);

  const handleReorder = useCallback(
    async (orderedIds: string[]) => {
      if (!clientRef.current || queuePendingRef.current) return;
      const baseRevision = snapshotRef.current?.queueRevision;
      queuePendingRef.current = true;
      setQueuePending(true);
      try {
        const res = await clientRef.current.reorderQueue(orderedIds, baseRevision);
        applyQueuePayload(res);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const conflictItems = err.body?.items as QueueItem[] | undefined;
          const conflictRev = err.body?.revision as number | undefined;
          if (Array.isArray(conflictItems)) {
            setSnapshot((prev) =>
              prev
                ? {
                    ...prev,
                    queue: conflictItems,
                    queueRevision: conflictRev ?? prev.queueRevision,
                  }
                : prev
            );
          }
          showToast(t("errQueueConflict"));
        } else {
          showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
        }
        throw err;
      } finally {
        queuePendingRef.current = false;
        setQueuePending(false);
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const displayRoomCode = snapshot?.roomCode ?? session?.code ?? null;
  const activeMemberCount = snapshot
    ? Math.max(
        1,
        Object.values(snapshot.members).filter((m) => !m.isBanned && m.isOnline !== false).length
      )
    : 1;
  const isPrivileged = session?.role === "host" || session?.role === "cohost";
  const selfMember = session && snapshot ? snapshot.members[session.memberId] : undefined;
  const isMuted = Boolean(selfMember?.isMuted);
  const upNextCount = snapshot
    ? snapshot.queue.filter((i) => i.status !== "pending_approval").length
    : 0;
  const isWideSplit = useMediaQuery(
    "(orientation: landscape) and (min-width: 560px), (min-width: 1024px)"
  );
  const isCompactHeight = useMediaQuery("(max-height: 540px)");

  const effectiveDockMode: PlayerViewMode = isWideSplit
    ? activeMode === "queue"
      ? "queue"
      : "lyrics"
    : activeMode;

  // Per-device lyrics timing offset (rendered next to the track title when Lyrics is visible)
  const [lyricsOffsetMs, setLyricsOffsetMs] = useState<number>(loadSavedLyricsOffsetMs);
  const adjustLyricsOffset = useCallback((deltaMs: number) => {
    setLyricsOffsetMs((prev) => {
      const next = Math.max(
        LYRICS_OFFSET_MIN_MS,
        Math.min(LYRICS_OFFSET_MAX_MS, prev + deltaMs)
      );
      saveLyricsOffsetMs(next);
      return next;
    });
  }, []);
  const resetLyricsOffset = useCallback(() => {
    setLyricsOffsetMs(0);
    saveLyricsOffsetMs(0);
  }, []);

  const globalLyricsOffsetMs = snapshot?.permissions.globalLyricsOffsetMs ?? 0;
  const effectiveLyricsOffsetMs = Math.max(
    -10000,
    Math.min(10000, globalLyricsOffsetMs + lyricsOffsetMs)
  );

  const hasSyncedLyricsReady = Boolean(
    snapshot?.lyrics &&
      snapshot.lyrics.status === "ready" &&
      snapshot.lyrics.data &&
      snapshot.lyrics.format !== "plain" &&
      snapshot.lyrics.syncType !== "none"
  );

  const lyricsOffsetControl: LyricsOffsetProps | null = hasSyncedLyricsReady
    ? {
        offsetMs: lyricsOffsetMs,
        minMs: LYRICS_OFFSET_MIN_MS,
        maxMs: LYRICS_OFFSET_MAX_MS,
        stepMs: LYRICS_OFFSET_STEP_MS,
        onAdjust: adjustLyricsOffset,
        onReset: resetLyricsOffset,
      }
    : null;

  // Auto-hide upper controls (scrubber + playback/Vote Skip + volume) after 3.5s while reading lyrics on portrait mobile
  const [lyricsControlsVisible, setLyricsControlsVisible] = useState(true);
  const lyricsHideTimerRef = useRef<number | null>(null);

  const clearLyricsHideTimer = useCallback(() => {
    if (lyricsHideTimerRef.current !== null) {
      window.clearTimeout(lyricsHideTimerRef.current);
      lyricsHideTimerRef.current = null;
    }
  }, []);

  const scheduleLyricsAutoHide = useCallback(() => {
    clearLyricsHideTimer();
    if (!isWideSplit && activeMode === "lyrics") {
      lyricsHideTimerRef.current = window.setTimeout(() => {
        setLyricsControlsVisible(false);
      }, 3500);
    }
  }, [clearLyricsHideTimer, isWideSplit, activeMode]);

  const revealLyricsControls = useCallback(() => {
    setLyricsControlsVisible(true);
    scheduleLyricsAutoHide();
  }, [scheduleLyricsAutoHide]);

  useEffect(() => {
    if (!isWideSplit && activeMode === "lyrics") {
      setLyricsControlsVisible(true);
      scheduleLyricsAutoHide();
    } else {
      clearLyricsHideTimer();
      setLyricsControlsVisible(true);
    }
    return clearLyricsHideTimer;
  }, [isWideSplit, activeMode, scheduleLyricsAutoHide, clearLyricsHideTimer]);

  const hideUpperControls =
    !isWideSplit && activeMode === "lyrics" && !lyricsControlsVisible;

  const handleToggleMode = useCallback(
    (mode: "lyrics" | "queue") => {
      if (isWideSplit) {
        setActiveMode((prev) => {
          const currentRight = prev === "queue" ? "queue" : "lyrics";
          if (mode === "queue") {
            return currentRight === "queue" ? "lyrics" : "queue";
          }
          return "lyrics";
        });
      } else {
        setActiveMode((prev) => (prev === mode ? "artwork" : mode));
      }
    },
    [isWideSplit]
  );

  return (
    <div className="relative min-h-dvh text-white">
      <AmbientBackdrop
        albumArtUrl={snapshot?.nowPlaying.albumArtUrl ?? null}
        seed={snapshot?.nowPlaying.title ?? snapshot?.roomName}
        active={Boolean(session && snapshot)}
        landscapeArtBleed={Boolean(session && snapshot && isWideSplit)}
      />

      {!session ? (
        <div className="relative z-10">
          <NumericCodePad
            initialCode={initialCode}
            loading={joining}
            error={joinError}
            onJoin={(c, name) => void handleJoinByCode(c, name)}
          />
        </div>
      ) : (
        <div
          className={`relative z-10 flex h-dvh w-full flex-col overflow-hidden ${
            isCompactHeight
              ? "px-4 pb-[max(0.65rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))] sm:px-6"
              : "px-5 pb-[max(1.1rem,env(safe-area-inset-bottom))] pt-[max(0.85rem,env(safe-area-inset-top))] sm:px-8"
          }`}
        >
          {/* Top Room Bar: Room Name + Status + Listeners on Left; Language, QR Code, Exit on Right */}
          <header
            className={`mx-auto flex w-full max-w-6xl shrink-0 items-center justify-between gap-3 ${
              isCompactHeight ? "pb-1.5" : "pb-2.5"
            }`}
          >
            <div
              className={`flex min-w-0 items-center gap-2 text-white/85 ${
                isCompactHeight ? "text-xs" : "text-[13px]"
              }`}
            >
              <span className="truncate font-semibold tracking-tight text-white">
                {snapshot?.roomName || t("appName")}
              </span>
              <span
                title={connStatus === "connected" ? t("connected") : t("connecting")}
                className={`inline-flex h-2 w-2 shrink-0 rounded-full ${
                  connStatus === "connected"
                    ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]"
                    : connStatus === "offline"
                      ? "bg-red-400"
                      : "animate-pulse bg-amber-400"
                }`}
              />
              {snapshot && (
                <button
                  type="button"
                  onClick={() => setMembersOpen(true)}
                  aria-label={t("membersTitle")}
                  title={t("membersTitle")}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white/[0.12] px-2 py-0.5 text-white/80 backdrop-blur-md transition hover:bg-white/[0.22] hover:text-white active:scale-95"
                >
                  <Users className="h-3.5 w-3.5" />
                  <span className="tabular-nums font-medium">{activeMemberCount}</span>
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setLocale(locale === "en" ? "id" : "en")}
                aria-label="Toggle language"
                className={`flex shrink-0 items-center justify-center rounded-full bg-white/[0.15] font-semibold uppercase tracking-wide text-white/90 backdrop-blur-md transition hover:bg-white/[0.25] hover:text-white active:scale-95 ${
                  isCompactHeight ? "h-7 px-2.5 text-[11px]" : "h-8 px-3 text-xs"
                }`}
              >
                {locale}
              </button>
              <button
                type="button"
                onClick={() => setQrOpen(true)}
                aria-label={t("shareRoom")}
                title={t("shareRoom")}
                className={`flex shrink-0 items-center justify-center rounded-full bg-white/[0.15] text-white/90 backdrop-blur-md transition hover:bg-white/[0.25] hover:text-white active:scale-95 ${
                  isCompactHeight ? "h-7 w-7" : "h-8 w-8"
                }`}
              >
                <QrCode className={isCompactHeight ? "h-3.5 w-3.5" : "h-4 w-4"} />
              </button>
              <button
                type="button"
                onClick={handleLeave}
                aria-label={t("leaveRoom")}
                title={t("leaveRoom")}
                className={`flex shrink-0 items-center justify-center rounded-full bg-white/[0.15] text-white/90 backdrop-blur-md transition hover:bg-red-500/35 hover:text-white active:scale-95 ${
                  isCompactHeight ? "h-7 w-7" : "h-8 w-8"
                }`}
              >
                <LogOut className={isCompactHeight ? "h-3.5 w-3.5" : "h-4 w-4"} />
              </button>
            </div>
          </header>

          {/* Reconnecting / Offline Pill */}
          <AnimatePresence>
            {(connStatus === "reconnecting" || connStatus === "offline") && (
              <motion.div
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                className="mx-auto mb-2 flex shrink-0 items-center justify-center gap-2 rounded-full bg-amber-500/20 px-4 py-1.5 text-xs font-medium text-amber-100 backdrop-blur-lg"
              >
                <WifiOff className="h-3.5 w-3.5" />
                <span>
                  {connStatus === "offline" ? t("offlineBanner") : t("reconnecting")}
                </span>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Full-Bleed Apple Music Stage */}
          {snapshot ? (
            isWideSplit ? (
              /* Rotated Landscape & Desktop Split: Album Art + Controls Left, Smooth Lyrics / Queue Right */
              <main
                className={`mx-auto flex min-h-0 w-full max-w-6xl flex-1 items-stretch ${
                  isCompactHeight ? "gap-6" : "gap-10 lg:gap-14"
                }`}
              >
                <div className="flex w-[44%] max-w-[420px] shrink-0 flex-col justify-center">
                  <NowPlayingArtwork
                    nowPlaying={snapshot.nowPlaying}
                    compact={isCompactHeight}
                    hideArtwork={isCompactHeight}
                    lyricsOffset={
                      effectiveDockMode === "lyrics" ? lyricsOffsetControl : null
                    }
                  />
                  <div className={isCompactHeight ? "mt-2.5" : "mt-4"}>
                    <PlayerDock
                      nowPlaying={snapshot.nowPlaying}
                      activeDeviceName={snapshot.activeDeviceName}
                      permissions={snapshot.permissions}
                      role={session.role}
                      memberId={session.memberId}
                      activeMemberCount={activeMemberCount}
                      activeMode={effectiveDockMode}
                      upNextCount={upNextCount}
                      compact={isCompactHeight}
                      actionLocked={playbackPending || connStatus !== "connected"}
                      frozen={lyricsFrozen}
                      onToggleMode={handleToggleMode}
                      onOpenAirplay={() => setHostDrawerOpen(true)}
                      onPlaybackAction={handlePlaybackAction}
                      onVoteSkip={handleVoteSkip}
                    />
                  </div>
                </div>

                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  {effectiveDockMode === "queue" ? (
                    <motion.div
                      key="landscape-queue"
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                      className="flex min-h-0 flex-1 flex-col"
                    >
                        <QueueDrawer
                          queue={snapshot.queue}
                          autoplayPreview={snapshot.autoplayPreview ?? []}
                          members={snapshot.members}
                          permissions={snapshot.permissions}
                          role={session.role}
                          memberId={session.memberId}
                          nowPlayingUri={snapshot.nowPlaying.trackUri}
                          isMuted={isMuted}
                          actionsLocked={queuePending || connStatus !== "connected"}
                          onSearch={handleSearch}
                          onEnqueue={handleEnqueue}
                          onApprove={handleApprove}
                          onReject={handleReject}
                          onRemove={handleRemove}
                          onPlayNext={handlePlayNext}
                          onMove={handleMove}
                          onClearQueue={handleClearQueue}
                          onReorder={handleReorder}
                        />
                      </motion.div>
                    ) : (
                      <motion.div
                        key="landscape-lyrics"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        className="flex min-h-0 flex-1 flex-col"
                      >
                        <BraccatoLyricsPanel
                          nowPlaying={snapshot.nowPlaying}
                          lyrics={snapshot.lyrics ?? null}
                          role={session.role}
                          offsetMs={effectiveLyricsOffsetMs}
                          frozen={lyricsFrozen}
                          seekLocked={playbackPending || connStatus !== "connected"}
                          onSeek={
                            isPrivileged
                              ? (positionMs) => {
                                  void handlePlaybackAction("seek", { positionMs });
                                }
                              : undefined
                          }
                        />
                      </motion.div>
                    )}
                </div>
              </main>
            ) : (
              /* Portrait Mobile Full-Bleed Layout: Smooth Page Transitions Above a Stationary PlayerDock */
              <main className="mx-auto flex min-h-0 w-full max-w-[440px] flex-1 flex-col">
                <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                  {activeMode === "artwork" ? (
                    <motion.div
                      key="portrait-artwork"
                      initial={{ opacity: 0, scale: 0.98, y: 8 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                      className="flex min-h-0 flex-1 flex-col justify-center pb-3"
                    >
                        <NowPlayingArtwork nowPlaying={snapshot.nowPlaying} />
                      </motion.div>
                    ) : activeMode === "lyrics" ? (
                      <motion.div
                        key="portrait-lyrics"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        className="flex min-h-0 flex-1 flex-col"
                      >
                        <MiniPlayerHeader
                          nowPlaying={snapshot.nowPlaying}
                          onReturnToArtwork={() => setActiveMode("artwork")}
                          lyricsOffset={lyricsOffsetControl}
                        />
                        <BraccatoLyricsPanel
                          nowPlaying={snapshot.nowPlaying}
                          lyrics={snapshot.lyrics ?? null}
                          role={session.role}
                          offsetMs={effectiveLyricsOffsetMs}
                          frozen={lyricsFrozen}
                          seekLocked={playbackPending || connStatus !== "connected"}
                          onTapLyrics={revealLyricsControls}
                          onSeek={
                            isPrivileged
                              ? (positionMs) => {
                                  void handlePlaybackAction("seek", { positionMs });
                                }
                              : undefined
                          }
                        />
                      </motion.div>
                    ) : (
                      <motion.div
                        key="portrait-queue"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        className="flex min-h-0 flex-1 flex-col"
                      >
                        <MiniPlayerHeader
                          nowPlaying={snapshot.nowPlaying}
                          onReturnToArtwork={() => setActiveMode("artwork")}
                        />
                        <QueueDrawer
                          queue={snapshot.queue}
                          autoplayPreview={snapshot.autoplayPreview ?? []}
                          members={snapshot.members}
                          permissions={snapshot.permissions}
                          role={session.role}
                          memberId={session.memberId}
                          nowPlayingUri={snapshot.nowPlaying.trackUri}
                          isMuted={isMuted}
                          actionsLocked={queuePending || connStatus !== "connected"}
                          onSearch={handleSearch}
                          onEnqueue={handleEnqueue}
                          onApprove={handleApprove}
                          onReject={handleReject}
                          onRemove={handleRemove}
                          onPlayNext={handlePlayNext}
                          onMove={handleMove}
                          onClearQueue={handleClearQueue}
                          onReorder={handleReorder}
                        />
                      </motion.div>
                    )}
                </div>

                {/* Single Stationary PlayerDock pinned at bottom across Artwork, Lyrics, and Queue */}
                <div className="shrink-0 pt-2">
                  <PlayerDock
                    nowPlaying={snapshot.nowPlaying}
                    activeDeviceName={snapshot.activeDeviceName}
                    permissions={snapshot.permissions}
                    role={session.role}
                    memberId={session.memberId}
                    activeMemberCount={activeMemberCount}
                    activeMode={effectiveDockMode}
                    upNextCount={upNextCount}
                    hideUpperControls={hideUpperControls}
                    actionLocked={playbackPending || connStatus !== "connected"}
                    frozen={lyricsFrozen}
                    onUserInteract={
                      activeMode === "lyrics" ? revealLyricsControls : undefined
                    }
                    onToggleMode={handleToggleMode}
                    onOpenAirplay={() => setHostDrawerOpen(true)}
                    onPlaybackAction={handlePlaybackAction}
                    onVoteSkip={handleVoteSkip}
                  />
                </div>
              </main>
            )
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-sm text-white/65">
              <div className="flex items-center gap-2.5">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t("joiningButton")}</span>
              </div>
              <GlassButton size="sm" variant="glass" onClick={handleLeave}>
                {t("cancelConnection")}
              </GlassButton>
            </div>
          )}

          {snapshot && (
            <>
              <HostControlDrawer
                open={hostDrawerOpen}
                onClose={() => setHostDrawerOpen(false)}
                role={session.role}
                permissions={snapshot.permissions}
                members={snapshot.members}
                bans={bans}
                activeDeviceId={snapshot.activeDeviceId}
                onVerifyPin={handleVerifyPin}
                onFetchDevices={async () => {
                  if (!clientRef.current) return [];
                  const res = await clientRef.current.getDevices();
                  return res.devices;
                }}
                onFetchBans={async () => {
                  if (!clientRef.current) return [];
                  try {
                    const res = await clientRef.current.getBans();
                    setBans(res.bans);
                    return res.bans;
                  } catch {
                    return [];
                  }
                }}
                onSelectDevice={async (deviceId, deviceName) => {
                  if (!clientRef.current) return;
                  const prevDeviceId = snapshotRef.current?.activeDeviceId ?? null;
                  const prevDeviceName = snapshotRef.current?.activeDeviceName ?? null;
                  setSnapshot((prev) =>
                    prev
                      ? {
                          ...prev,
                          activeDeviceId: deviceId,
                          activeDeviceName: deviceName ?? prev.activeDeviceName,
                        }
                      : prev
                  );
                  showToast(t("toastSpeakerSwitched"));
                  try {
                    const dev = await clientRef.current.selectDevice(deviceId);
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            activeDeviceId: dev.activeDeviceId,
                            activeDeviceName: dev.activeDeviceName,
                          }
                        : prev
                    );
                  } catch (err) {
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            activeDeviceId: prevDeviceId,
                            activeDeviceName: prevDeviceName,
                          }
                        : prev
                    );
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    throw err;
                  }
                }}
                onUpdatePermissions={async (patch: Partial<Permissions>) => {
                  if (!clientRef.current) return;
                  const prevPerms = snapshotRef.current?.permissions;
                  setSnapshot((prev) =>
                    prev ? { ...prev, permissions: { ...prev.permissions, ...patch } } : prev
                  );
                  try {
                    const res = await clientRef.current.updatePermissions(patch);
                    setSnapshot((prev) =>
                      prev ? { ...prev, permissions: res.permissions } : prev
                    );
                  } catch (err) {
                    if (prevPerms) {
                      setSnapshot((prev) =>
                        prev ? { ...prev, permissions: prevPerms } : prev
                      );
                    }
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onManageMember={async (memberId, action, options) => {
                  if (!clientRef.current) return;
                  const prevMembers = snapshotRef.current?.members;
                  setSnapshot((prev) => {
                    if (!prev) return prev;
                    const nextMembers: Record<string, Member> = { ...prev.members };
                    const target = nextMembers[memberId];
                    if (target) {
                      if (action === "promote") {
                        nextMembers[memberId] = { ...target, role: "cohost" };
                      } else if (action === "demote") {
                        nextMembers[memberId] = { ...target, role: "guest" };
                      } else if (action === "mute") {
                        nextMembers[memberId] = { ...target, isMuted: true };
                      } else if (action === "unmute") {
                        nextMembers[memberId] = { ...target, isMuted: false };
                      } else if (action === "kick" || action === "ban") {
                        delete nextMembers[memberId];
                      }
                    }
                    return { ...prev, members: nextMembers };
                  });
                  try {
                    const res = await clientRef.current.manageMember(memberId, action, options);
                    setSnapshot((prev) =>
                      prev ? { ...prev, members: res.members } : prev
                    );
                    if (Array.isArray(res.bans)) {
                      setBans(res.bans);
                    }
                    if (action === "kick") {
                      showToast(t("toastMemberKicked"));
                    } else if (action === "ban") {
                      showToast(t("toastMemberBanned"));
                    }
                  } catch (err) {
                    if (prevMembers) {
                      setSnapshot((prev) =>
                        prev ? { ...prev, members: prevMembers } : prev
                      );
                    }
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onDeleteBan={async (banId) => {
                  if (!clientRef.current) return;
                  const prevBans = bans;
                  setBans((cur) => cur.filter((b) => b.banId !== banId));
                  try {
                    const res = await clientRef.current.deleteBan(banId);
                    setBans(res.bans);
                    showToast(t("toastBanRemoved"));
                  } catch (err) {
                    setBans(prevBans);
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onTransferHost={async (targetMemberId) => {
                  if (!clientRef.current) return;
                  const prevMembers = snapshotRef.current?.members;
                  const prevSession = sessionRef.current;
                  setSnapshot((prev) => {
                    if (!prev) return prev;
                    const nextMembers: Record<string, Member> = {};
                    for (const [id, m] of Object.entries(prev.members)) {
                      if (id === targetMemberId) {
                        nextMembers[id] = { ...m, role: "host" };
                      } else if (m.role === "host") {
                        nextMembers[id] = { ...m, role: "cohost" };
                      } else {
                        nextMembers[id] = m;
                      }
                    }
                    return { ...prev, members: nextMembers };
                  });
                  if (prevSession && prevSession.memberId !== targetMemberId) {
                    const demoted: StoredSession = { ...prevSession, role: "cohost" };
                    saveStoredSession(demoted);
                    setSession(demoted);
                  }
                  try {
                    const res = await clientRef.current.transferHost(targetMemberId);
                    setSnapshot((prev) =>
                      prev ? { ...prev, members: res.members } : prev
                    );
                  } catch (err) {
                    if (prevMembers) {
                      setSnapshot((prev) =>
                        prev ? { ...prev, members: prevMembers } : prev
                      );
                    }
                    if (prevSession) {
                      saveStoredSession(prevSession);
                      setSession(prevSession);
                    }
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onInitHandoff={async () => {
                  if (!clientRef.current) return null;
                  try {
                    return await clientRef.current.initHandoff();
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    return null;
                  }
                }}
              />

              <QrShareModal
                open={qrOpen}
                onClose={() => setQrOpen(false)}
                roomCode={displayRoomCode}
                roomName={snapshot.roomName}
              />
              <MembersModal
                open={membersOpen}
                onClose={() => setMembersOpen(false)}
                members={snapshot.members}
                currentMemberId={session.memberId}
                skipVotes={snapshot.nowPlaying.skipVotes}
              />
            </>
          )}
        </div>
      )}

      {/* Kick / Permaban Reason Modal */}
      <AnimatePresence>
        {removedNotice && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
            onClick={() => setRemovedNotice(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ type: "spring", stiffness: 320, damping: 28 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm"
            >
              <GlassCard className="p-6 text-center">
                <div
                  className={`mx-auto mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl border ${
                    removedNotice.action === "ban"
                      ? "border-red-400/35 bg-red-500/20 text-red-300"
                      : "border-amber-400/35 bg-amber-500/20 text-amber-200"
                  }`}
                >
                  {removedNotice.action === "ban" ? (
                    <Ban className="h-6 w-6" />
                  ) : (
                    <UserMinus className="h-6 w-6" />
                  )}
                </div>

                <h3 className="text-lg font-bold tracking-tight text-white">
                  {removedNotice.action === "ban"
                    ? t("permabannedTitle")
                    : t("kickedTitle")}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-white/65">
                  {removedNotice.action === "ban"
                    ? t("permabannedSubtitle")
                    : t("kickedSubtitle")}
                </p>

                <div className="mt-4 rounded-2xl border border-white/10 bg-white/[0.05] px-4 py-3 text-left">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-white/45">
                    {t("moderationReasonLabel")}
                  </p>
                  <p className="mt-1 break-words text-sm text-white/90">
                    {removedNotice.reason?.trim()
                      ? removedNotice.reason
                      : t("noReasonProvided")}
                  </p>
                </div>

                <GlassButton
                  type="button"
                  variant="primary"
                  className="mt-5 w-full"
                  onClick={() => setRemovedNotice(null)}
                >
                  {t("dismissNotice")}
                </GlassButton>
              </GlassCard>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Subtle Glass Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full border border-white/20 bg-neutral-900/90 px-4 py-2 text-xs font-medium text-white shadow-glass backdrop-blur-xl"
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default App;
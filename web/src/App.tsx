import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Crown,
  Globe,
  Loader2,
  Lock,
  LogOut,
  QrCode,
  Search,
  Users,
  WifiOff,
} from "lucide-react";
import { AmbientBackdrop } from "./components/glass/AmbientBackdrop";
import { GlassButton } from "./components/glass/GlassCard";
import { NumericCodePad } from "./components/join/NumericCodePad";
import { BraccatoLyricsPanel } from "./components/room/BraccatoLyricsPanel";
import { HostControlDrawer } from "./components/room/HostControlDrawer";
import { NowPlayingHero } from "./components/room/NowPlayingHero";
import { QrShareModal } from "./components/room/QrShareModal";
import { QueueDrawer } from "./components/room/QueueDrawer";
import { SearchSheet } from "./components/room/SearchSheet";
import { useT } from "./i18n";
import {
  ApiError,
  clearStoredSession,
  formatRoomCode,
  HostClient,
  loadStoredSession,
  parseHashDeepLink,
  resolveRoomCode,
  saveStoredSession,
} from "./lib/hostClient";
import type {
  ConnectionStatus,
  Member,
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
  const [mobileView, setMobileView] = useState<"player" | "lyrics" | "queue">("player");
  const [desktopRightView, setDesktopRightView] = useState<"queue" | "lyrics">("queue");
  const [searchOpen, setSearchOpen] = useState(false);
  const [hostDrawerOpen, setHostDrawerOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const clientRef = useRef<HostClient | null>(null);
  const snapshotRef = useRef<RoomSnapshot | null>(null);
  const sessionRef = useRef<StoredSession | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastReResolveAtRef = useRef<number>(0);
  const rejoiningRef = useRef<boolean>(false);
  const clockSyncRef = useRef<ClockSyncState | null>(null);
  const syncTimersRef = useRef<number[]>([]);
  const syncInFlightRef = useRef<boolean>(false);
  const lastBurstTrackRef = useRef<string | null>(null);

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
  }, []);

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
          if (!metadataChanged && driftMs < 120) {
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
    [anchorNowPlaying, updateClockOffset]
  );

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
    setConnStatus("connecting");
    window.history.replaceState(null, "", "/");
  }, []);

  const handleAuthExpired = useCallback(async (expiredSession: StoredSession) => {
    if (rejoiningRef.current) return;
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
    } catch {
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
          } catch {
            setJoinError(t("errConnectionFailed"));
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
      onStatusChange: setConnStatus,
      onAuthExpired: () => {
        if (!cancelled) void handleAuthExpired(session);
      },
      onSnapshot: (snap) => {
        const prevTrack = snapshotRef.current?.nowPlaying.trackUri ?? null;
        const anchoredNp = anchorNowPlaying(snap.nowPlaying, snap.serverTimeMs);
        setSnapshot({ ...snap, nowPlaying: anchoredNp });
        const self = snap.members[session.memberId];
        if (self && self.role !== session.role) {
          const updated = { ...session, role: self.role };
          saveStoredSession(updated);
          setSession(updated);
        }
        if (!clockSyncRef.current || prevTrack !== anchoredNp.trackUri) {
          lastBurstTrackRef.current = anchoredNp.trackUri;
          scheduleSyncBurst([350, 1800, 3800], prevTrack !== null && prevTrack !== anchoredNp.trackUri);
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

        setSnapshot((prev) => (prev ? { ...prev, nowPlaying: anchoredNp } : prev));

        if (trackChanged) {
          lastBurstTrackRef.current = anchoredNp.trackUri;
          scheduleSyncBurst([800, 2200, 4500], true);
        } else if (resumed || jumped) {
          scheduleSyncBurst([750, 2100], true);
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
    clearSyncTimers,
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
        if (err.status === 429) setJoinError(t("errRateLimited"));
        else setJoinError(t("errConnectionFailed"));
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
      if (!clientRef.current) return;
      const curSnap = snapshotRef.current;
      const curSession = sessionRef.current;
      const privileged = curSession?.role === "host" || curSession?.role === "cohost";
      const optimisticStatus =
        curSnap?.permissions.requireApproval && !privileged ? "pending_approval" : "queued";
      const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const optimisticItem: QueueItem = {
        id: optId,
        trackUri: track.trackUri,
        title: track.title,
        artist: track.artist,
        albumArtUrl: track.albumArtUrl,
        durationMs: track.durationMs,
        isExplicit: track.isExplicit,
        addedBy: curSession?.memberId ?? "",
        status: optimisticStatus,
        skipVotes: [],
        source: "openjam",
        addedAt: Date.now() / 1000,
      };

      setSnapshot((prev) =>
        prev
          ? { ...prev, queue: normalizeQueueSegments([...prev.queue, optimisticItem]) }
          : prev
      );
      showToast(
        optimisticStatus === "pending_approval"
          ? t("toastTrackPending")
          : t("toastTrackQueued")
      );

      try {
        const res = await clientRef.current.addToQueue(track);
        applyQueuePayload(res.queue);
      } catch (err) {
        setSnapshot((prev) =>
          prev ? { ...prev, queue: prev.queue.filter((i) => i.id !== optId) } : prev
        );
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
        throw err;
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
      if (!clientRef.current) return;
      const prevNowPlaying = snapshotRef.current?.nowPlaying;
      const now = Date.now();

      setSnapshot((prev) => {
        if (!prev) return prev;
        const np = prev.nowPlaying;
        let nextNp = np;
        const anchorMs = np.syncedAtLocalMs ?? np.updatedAt;
        if (action === "play") {
          nextNp = { ...np, isPlaying: true, syncedAtLocalMs: now };
        } else if (action === "pause") {
          const elapsed = np.isPlaying ? Math.max(0, now - anchorMs) : 0;
          const pausedPos =
            np.durationMs > 0 ? Math.min(np.durationMs, np.positionMs + elapsed) : np.positionMs;
          nextNp = {
            ...np,
            isPlaying: false,
            positionMs: pausedPos,
            syncedAtLocalMs: now,
          };
        } else if (action === "seek" && payload?.positionMs !== undefined) {
          nextNp = { ...np, positionMs: payload.positionMs, syncedAtLocalMs: now };
        } else if (action === "volume" && payload?.volumePercent !== undefined) {
          nextNp = { ...np, volumePercent: payload.volumePercent };
        } else if (action === "next") {
          nextNp = { ...np, skipVotes: [] };
        } else if (action === "prev") {
          nextNp = { ...np, positionMs: 0, syncedAtLocalMs: now };
        }
        return { ...prev, nowPlaying: nextNp };
      });

      try {
        const res = await clientRef.current.playbackAction(action, payload);
        // Do not feed slow Spotify-API POST RTT into clockSyncRef; anchor with calibrated offset.
        if (res.nowPlaying && action !== "next" && action !== "prev") {
          const anchored = anchorNowPlaying(res.nowPlaying, res.serverTimeMs);
          setSnapshot((prev) => (prev ? { ...prev, nowPlaying: anchored } : prev));
        }
        if (action === "next" || action === "prev") {
          scheduleSyncBurst([750, 2100, 4200], true);
        } else if (action === "seek" || action === "play") {
          scheduleSyncBurst([700, 2000], true);
        }
      } catch (err) {
        if (prevNowPlaying) {
          setSnapshot((prev) => (prev ? { ...prev, nowPlaying: prevNowPlaying } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [anchorNowPlaying, scheduleSyncBurst, showToast, t]
  );

  const handleVoteSkip = useCallback(async () => {
    if (!clientRef.current) return;
    const prevNowPlaying = snapshotRef.current?.nowPlaying;
    const myId = sessionRef.current?.memberId;

    if (myId) {
      setSnapshot((prev) => {
        if (!prev || prev.nowPlaying.skipVotes.includes(myId)) return prev;
        return {
          ...prev,
          nowPlaying: {
            ...prev.nowPlaying,
            skipVotes: [...prev.nowPlaying.skipVotes, myId],
          },
        };
      });
    }

    try {
      const res = await clientRef.current.voteSkip();
      if (res.skipped) {
        showToast(t("toastSkipped"));
        scheduleSyncBurst([750, 2100, 4200], true);
      }
    } catch (err) {
      if (prevNowPlaying) {
        setSnapshot((prev) => (prev ? { ...prev, nowPlaying: prevNowPlaying } : prev));
      }
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
    }
  }, [scheduleSyncBurst, showToast, t]);

  const handleApprove = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || itemId.startsWith("opt-")) return;
      const prevQueue = snapshotRef.current?.queue;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const updated = prev.queue.map((i) =>
          i.id === itemId ? { ...i, status: "queued" as const } : i
        );
        return { ...prev, queue: normalizeQueueSegments(updated) };
      });
      showToast(t("toastTrackApproved"));

      try {
        const res = await clientRef.current.approveQueueItem(itemId);
        applyQueuePayload(res.queue);
      } catch (err) {
        if (prevQueue) {
          setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleReject = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || itemId.startsWith("opt-")) return;
      const prevQueue = snapshotRef.current?.queue;
      setSnapshot((prev) =>
        prev ? { ...prev, queue: prev.queue.filter((i) => i.id !== itemId) } : prev
      );
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "reject");
        applyQueuePayload(res.queue);
      } catch (err) {
        if (prevQueue) {
          setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleRemove = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || itemId.startsWith("opt-")) return;
      const prevQueue = snapshotRef.current?.queue;
      setSnapshot((prev) =>
        prev ? { ...prev, queue: prev.queue.filter((i) => i.id !== itemId) } : prev
      );
      try {
        const res = await clientRef.current.removeQueueItem(itemId);
        applyQueuePayload(res.queue);
      } catch (err) {
        if (prevQueue) {
          setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handlePlayNext = useCallback(
    async (itemId: string) => {
      if (!clientRef.current || itemId.startsWith("opt-")) return;
      const prevQueue = snapshotRef.current?.queue;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const locked = prev.queue.filter((i) => i.status === "locked" || i.status === "dispatched");
        const unlocked = prev.queue.filter((i) => i.status === "queued");
        const pending = prev.queue.filter((i) => i.status === "pending_approval");
        const idx = unlocked.findIndex((i) => i.id === itemId);
        if (idx <= 0) return prev;
        const nextUnlocked = [...unlocked];
        const [moved] = nextUnlocked.splice(idx, 1);
        nextUnlocked.unshift(moved);
        return { ...prev, queue: [...locked, ...nextUnlocked, ...pending] };
      });
      showToast(t("toastTrackMovedNext"));

      try {
        const res = await clientRef.current.updateQueueItem(itemId, "play_next");
        applyQueuePayload(res.queue);
      } catch (err) {
        if (prevQueue) {
          setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleMove = useCallback(
    async (itemId: string, targetIndex: number) => {
      if (!clientRef.current || itemId.startsWith("opt-")) return;
      const prevQueue = snapshotRef.current?.queue;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const locked = prev.queue.filter((i) => i.status === "locked" || i.status === "dispatched");
        const unlocked = prev.queue.filter((i) => i.status === "queued");
        const pending = prev.queue.filter((i) => i.status === "pending_approval");
        const idx = unlocked.findIndex((i) => i.id === itemId);
        if (idx < 0) return prev;
        const clamped = Math.max(0, Math.min(unlocked.length - 1, targetIndex));
        if (clamped === idx) return prev;
        const nextUnlocked = [...unlocked];
        const [moved] = nextUnlocked.splice(idx, 1);
        nextUnlocked.splice(clamped, 0, moved);
        return { ...prev, queue: [...locked, ...nextUnlocked, ...pending] };
      });

      try {
        const res = await clientRef.current.updateQueueItem(itemId, "move", targetIndex);
        applyQueuePayload(res.queue);
      } catch (err) {
        if (prevQueue) {
          setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
        }
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleClearQueue = useCallback(async () => {
    if (!clientRef.current) return;
    const prevQueue = snapshotRef.current?.queue;
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            queue: prev.queue.filter((i) => i.status !== "queued"),
          }
        : prev
    );
    showToast(t("toastQueueCleared"));

    try {
      const res = await clientRef.current.clearQueue(false);
      applyQueuePayload(res.queue);
    } catch (err) {
      if (prevQueue) {
        setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
      }
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
    }
  }, [applyQueuePayload, showToast, t]);

  const handleReorder = useCallback(
    async (orderedIds: string[]) => {
      if (!clientRef.current) return;
      const prevQueue = snapshotRef.current?.queue;
      const baseRevision = snapshotRef.current?.queueRevision;

      setSnapshot((prev) => {
        if (!prev) return prev;
        const byId = new Map(prev.queue.map((i) => [i.id, i]));
        const seen = new Set<string>();
        const ordered: QueueItem[] = [];
        for (const id of orderedIds) {
          const item = byId.get(id);
          if (item && !seen.has(id)) {
            ordered.push(item);
            seen.add(id);
          }
        }
        for (const item of prev.queue) {
          if (!seen.has(item.id)) ordered.push(item);
        }
        return { ...prev, queue: normalizeQueueSegments(ordered) };
      });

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
          } else if (prevQueue) {
            setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
          }
          showToast(t("errQueueConflict"));
        } else {
          if (prevQueue) {
            setSnapshot((prev) => (prev ? { ...prev, queue: prevQueue } : prev));
          }
          showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
        }
        throw err;
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const displayRoomCode = snapshot?.roomCode ?? session?.code ?? null;
  const activeMemberCount = snapshot ? Object.keys(snapshot.members).length : 1;
  const isPrivileged = session?.role === "host" || session?.role === "cohost";
  const selfMember = session && snapshot ? snapshot.members[session.memberId] : undefined;
  const isMuted = Boolean(selfMember?.isMuted);
  const upNextCount = snapshot
    ? snapshot.queue.filter((i) => i.status !== "pending_approval").length
    : 0;
  const searchDisabledReason =
    snapshot && !isPrivileged
      ? isMuted
        ? t("youAreMuted")
        : !snapshot.permissions.allowGuestQueue
          ? t("queueDisabled")
          : null
      : null;

  return (
    <div className="min-h-dvh text-white">
      <AmbientBackdrop
        albumArtUrl={snapshot?.nowPlaying.albumArtUrl ?? null}
        seed={snapshot?.nowPlaying.title ?? snapshot?.roomName}
      />

      {!session ? (
        <NumericCodePad
          initialCode={initialCode}
          loading={joining}
          error={joinError}
          onJoin={(c, name) => void handleJoinByCode(c, name)}
        />
      ) : (
        <div className="mx-auto flex min-h-dvh max-w-6xl flex-col px-4 pb-28 pt-4 sm:px-6 lg:pb-12">
          {/* Top Glass Header */}
          <header className="mb-4 flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-base font-bold tracking-tight text-white sm:text-lg">
                  {snapshot?.roomName || t("appName")}
                </h1>
                <span
                  title={connStatus === "connected" ? t("connected") : t("connecting")}
                  className={`inline-flex h-2 w-2 shrink-0 rounded-full ${
                    connStatus === "connected"
                      ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]"
                      : connStatus === "offline"
                        ? "bg-red-400"
                        : "animate-pulse bg-amber-400"
                  }`}
                />
              </div>
              <div className="mt-1 flex items-center gap-2 whitespace-nowrap text-xs font-medium text-white/55">
                {displayRoomCode && (
                  <button
                    type="button"
                    onClick={() => setQrOpen(true)}
                    className="tabular-nums inline-flex items-center gap-1 rounded-full bg-white/[0.07] px-2 py-0.5 text-white/80 transition hover:bg-white/[0.14] hover:text-white"
                    title={t("shareRoom")}
                  >
                    <span className="hidden sm:inline text-white/55">{t("roomCodeLabel")} ·</span>
                    <span>{formatRoomCode(displayRoomCode)}</span>
                  </button>
                )}
                {snapshot && (
                  <span className="inline-flex items-center gap-1 text-white/50">
                    <Users className="h-3 w-3 shrink-0" />
                    <span className="tabular-nums">
                      {activeMemberCount}
                      <span className="hidden sm:inline"> {t("listeners")}</span>
                    </span>
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <GlassButton
                size="sm"
                variant="glass"
                onClick={() => setLocale(locale === "en" ? "id" : "en")}
                aria-label="Toggle language"
                className="h-9 min-w-[2.25rem] px-2.5 sm:px-3"
              >
                <Globe className="hidden h-3.5 w-3.5 sm:inline" />
                <span className="text-xs font-semibold uppercase tracking-wide">{locale}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant="glass"
                onClick={() => setQrOpen(true)}
                aria-label={t("shareRoom")}
                className="h-9 w-9 p-0 sm:w-auto sm:px-3.5"
              >
                <QrCode className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                <span className="hidden sm:inline">{t("shareRoom")}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant={isPrivileged ? "primary" : "glass"}
                onClick={() => setHostDrawerOpen(true)}
                aria-label={t("hostControls")}
                className="h-9 w-9 p-0 sm:w-auto sm:px-3.5"
              >
                {isPrivileged ? (
                  <Crown className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                ) : (
                  <Lock className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                )}
                <span className="hidden sm:inline">{t("hostControls")}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant="glass"
                onClick={handleLeave}
                aria-label={t("leaveRoom")}
                className="h-9 w-9 p-0 text-white/70 hover:border-red-400/30 hover:bg-red-500/15 hover:text-red-200"
              >
                <LogOut className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </GlassButton>
            </div>
          </header>

          {/* Reconnecting / Offline Pill */}
          <AnimatePresence>
            {(connStatus === "reconnecting" || connStatus === "offline") && (
              <motion.div
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                className="mb-4 flex items-center justify-center gap-2 rounded-full border border-amber-300/25 bg-amber-500/15 px-4 py-2 text-xs font-medium text-amber-100 backdrop-blur-lg"
              >
                <WifiOff className="h-3.5 w-3.5" />
                <span>
                  {connStatus === "offline" ? t("offlineBanner") : t("reconnecting")}
                </span>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Mobile Segmented Switcher (< lg) */}
          {snapshot && (
            <div className="mb-4 grid grid-cols-3 gap-1 rounded-full border border-white/15 bg-white/[0.07] p-1 text-xs backdrop-blur-md lg:hidden">
              <button
                type="button"
                onClick={() => setMobileView("player")}
                className={`rounded-full py-2 font-semibold transition ${
                  mobileView === "player"
                    ? "bg-white text-neutral-950"
                    : "text-white/65 hover:text-white"
                }`}
              >
                {t("nowPlaying")}
              </button>
              <button
                type="button"
                onClick={() => setMobileView("lyrics")}
                className={`rounded-full py-2 font-semibold transition ${
                  mobileView === "lyrics"
                    ? "bg-white text-neutral-950"
                    : "text-white/65 hover:text-white"
                }`}
              >
                {t("lyricsTab")}
              </button>
              <button
                type="button"
                onClick={() => setMobileView("queue")}
                className={`tabular-nums rounded-full py-2 font-semibold transition ${
                  mobileView === "queue"
                    ? "bg-white text-neutral-950"
                    : "text-white/65 hover:text-white"
                }`}
              >
                {t("upNext")} ({upNextCount})
              </button>
            </div>
          )}

          {/* Main 2-Column Responsive Stage */}
          {snapshot ? (
            <main className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-12">
              <div
                className={`${mobileView === "player" ? "block" : "hidden"} lg:col-span-5 lg:block`}
              >
                <NowPlayingHero
                  nowPlaying={snapshot.nowPlaying}
                  activeDeviceName={snapshot.activeDeviceName}
                  permissions={snapshot.permissions}
                  role={session.role}
                  memberId={session.memberId}
                  activeMemberCount={activeMemberCount}
                  onPlaybackAction={handlePlaybackAction}
                  onVoteSkip={handleVoteSkip}
                />
              </div>

              <div
                className={`${
                  mobileView === "queue" || mobileView === "lyrics" ? "block" : "hidden"
                } lg:col-span-7 lg:block`}
              >
                {/* Desktop Right-Column View Switcher (>= lg) */}
                <div className="mb-3 hidden grid-cols-2 gap-1 rounded-full border border-white/15 bg-white/[0.07] p-1 text-xs backdrop-blur-md lg:grid">
                  <button
                    type="button"
                    onClick={() => setDesktopRightView("queue")}
                    className={`tabular-nums rounded-full py-1.5 font-semibold transition ${
                      desktopRightView === "queue"
                        ? "bg-white text-neutral-950"
                        : "text-white/65 hover:text-white"
                    }`}
                  >
                    {t("upNext")} ({upNextCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setDesktopRightView("lyrics")}
                    className={`rounded-full py-1.5 font-semibold transition ${
                      desktopRightView === "lyrics"
                        ? "bg-white text-neutral-950"
                        : "text-white/65 hover:text-white"
                    }`}
                  >
                    {t("lyricsTab")}
                  </button>
                </div>

                <div
                  className={`${mobileView === "queue" ? "block" : "hidden"} ${
                    desktopRightView === "queue" ? "lg:block" : "lg:hidden"
                  }`}
                >
                  <QueueDrawer
                    queue={snapshot.queue}
                    autoplayPreview={snapshot.autoplayPreview ?? []}
                    members={snapshot.members}
                    permissions={snapshot.permissions}
                    role={session.role}
                    memberId={session.memberId}
                    onApprove={handleApprove}
                    onReject={handleReject}
                    onRemove={handleRemove}
                    onPlayNext={handlePlayNext}
                    onMove={handleMove}
                    onClearQueue={handleClearQueue}
                    onReorder={handleReorder}
                    onEnqueueAutoplay={handleEnqueue}
                  />
                </div>

                <div
                  className={`${mobileView === "lyrics" ? "block" : "hidden"} ${
                    desktopRightView === "lyrics" ? "lg:block" : "lg:hidden"
                  }`}
                >
                  <BraccatoLyricsPanel
                    nowPlaying={snapshot.nowPlaying}
                    lyrics={snapshot.lyrics ?? null}
                    role={session.role}
                    onSeek={
                      isPrivileged
                        ? (positionMs) => {
                            void handlePlaybackAction("seek", { positionMs });
                          }
                        : undefined
                    }
                  />
                </div>
              </div>
            </main>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-sm text-white/60">
              <div className="flex items-center gap-2.5">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t("joiningButton")}</span>
              </div>
              <GlassButton size="sm" variant="glass" onClick={handleLeave}>
                {t("cancelConnection")}
              </GlassButton>
            </div>
          )}

          {/* Floating Search Command Pill */}
          {snapshot && (
            <div className="fixed bottom-5 left-1/2 z-30 w-[calc(100%-2rem)] max-w-md -translate-x-1/2">
              <button
                type="button"
                disabled={Boolean(searchDisabledReason)}
                onClick={() => setSearchOpen(true)}
                className="flex w-full items-center gap-3 rounded-full border border-white/20 bg-neutral-900/80 px-5 py-3.5 text-left text-sm text-white/75 shadow-glass backdrop-blur-xl transition hover:border-white/35 hover:bg-neutral-900/90 hover:text-white disabled:cursor-not-allowed disabled:opacity-55"
              >
                {searchDisabledReason ? (
                  <Lock className="h-4 w-4 shrink-0 text-amber-300/80" />
                ) : (
                  <Search className="h-4 w-4 shrink-0 text-white/60" />
                )}
                <span className="truncate">
                  {searchDisabledReason || t("searchPlaceholder")}
                </span>
              </button>
            </div>
          )}

          {snapshot && (
            <>
              <SearchSheet
                open={searchOpen}
                onClose={() => setSearchOpen(false)}
                onSearch={handleSearch}
                onEnqueue={handleEnqueue}
                permissions={snapshot.permissions}
                role={session.role}
                queue={snapshot.queue}
                nowPlayingUri={snapshot.nowPlaying.trackUri}
                isMuted={isMuted}
              />

              <HostControlDrawer
                open={hostDrawerOpen}
                onClose={() => setHostDrawerOpen(false)}
                role={session.role}
                permissions={snapshot.permissions}
                members={snapshot.members}
                activeDeviceId={snapshot.activeDeviceId}
                onVerifyPin={handleVerifyPin}
                onFetchDevices={async () => {
                  if (!clientRef.current) return [];
                  const res = await clientRef.current.getDevices();
                  return res.devices;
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
                onManageMember={async (memberId, action) => {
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
                    const res = await clientRef.current.manageMember(memberId, action);
                    setSnapshot((prev) =>
                      prev ? { ...prev, members: res.members } : prev
                    );
                  } catch (err) {
                    if (prevMembers) {
                      setSnapshot((prev) =>
                        prev ? { ...prev, members: prevMembers } : prev
                      );
                    }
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
            </>
          )}
        </div>
      )}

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

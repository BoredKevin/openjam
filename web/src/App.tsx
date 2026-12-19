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
  Permissions,
  QueueItem,
  QueuePayload,
  RoomSnapshot,
  StoredSession,
  TrackResult,
} from "./types/openjam";

export function App() {
  const { t, locale, setLocale } = useT();
  const [session, setSession] = useState<StoredSession | null>(() => loadStoredSession());
  const [initialCode, setInitialCode] = useState<string>("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>("connecting");
  const [mobileView, setMobileView] = useState<"player" | "queue">("player");
  const [searchOpen, setSearchOpen] = useState(false);
  const [hostDrawerOpen, setHostDrawerOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const clientRef = useRef<HostClient | null>(null);
  const snapshotRef = useRef<RoomSnapshot | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastReResolveAtRef = useRef<number>(0);
  const rejoiningRef = useRef<boolean>(false);

  snapshotRef.current = snapshot;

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

  // Handle URL hash deep links (#c=482915, #h=<slug>, or #local=<port>)
  useEffect(() => {
    const link = parseHashDeepLink();
    if (link.code) {
      setInitialCode(link.code);
    } else if (link.tunnelUrl && !session) {
      const savedName = (() => {
        try {
          return localStorage.getItem("openjam_display_name") || t("unknownGuest");
        } catch {
          return t("unknownGuest");
        }
      })();
      void (async () => {
        setJoining(true);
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
  }, []);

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

    void client
      .getSnapshot()
      .then((snap) => {
        if (cancelled) return;
        setSnapshot((prev) => prev ?? snap);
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
        setSnapshot(snap);
        const self = snap.members[session.memberId];
        if (self && self.role !== session.role) {
          const updated = { ...session, role: self.role };
          saveStoredSession(updated);
          setSession(updated);
        }
      },
      onNowPlaying: (np) =>
        setSnapshot((prev) => (prev ? { ...prev, nowPlaying: np } : prev)),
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

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [session?.tunnelUrl, session?.token, session?.memberId, applyQueuePayload, handleAuthExpired, showToast, t]);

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

  const handleSearch = useCallback(async (q: string, signal?: AbortSignal) => {
    if (!clientRef.current) return [];
    return clientRef.current.search(q, signal);
  }, []);

  const handleEnqueue = useCallback(
    async (track: TrackResult) => {
      if (!clientRef.current) return;
      try {
        const res = await clientRef.current.addToQueue(track);
        applyQueuePayload(res.queue);
        showToast(
          res.item.status === "pending_approval"
            ? t("toastTrackPending")
            : t("toastTrackQueued")
        );
      } catch (err) {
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
      try {
        const res = await clientRef.current.playbackAction(action, payload);
        if (res.nowPlaying) {
          setSnapshot((prev) => (prev ? { ...prev, nowPlaying: res.nowPlaying } : prev));
        }
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [showToast, t]
  );

  const handleVoteSkip = useCallback(async () => {
    if (!clientRef.current) return;
    try {
      const res = await clientRef.current.voteSkip();
      if (res.skipped) showToast(t("toastSkipped"));
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
    }
  }, [showToast, t]);

  const handleApprove = useCallback(
    async (itemId: string) => {
      if (!clientRef.current) return;
      try {
        const res = await clientRef.current.approveQueueItem(itemId);
        applyQueuePayload(res.queue);
        showToast(t("toastTrackApproved"));
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleReject = useCallback(
    async (itemId: string) => {
      if (!clientRef.current) return;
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
      if (!clientRef.current) return;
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
      if (!clientRef.current) return;
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "play_next");
        applyQueuePayload(res.queue);
        showToast(t("toastTrackMovedNext"));
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      }
    },
    [applyQueuePayload, showToast, t]
  );

  const handleMove = useCallback(
    async (itemId: string, targetIndex: number) => {
      if (!clientRef.current) return;
      try {
        const res = await clientRef.current.updateQueueItem(itemId, "move", targetIndex);
        applyQueuePayload(res.queue);
      } catch (err) {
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
    try {
      const res = await clientRef.current.clearQueue(false);
      applyQueuePayload(res.queue);
      showToast(t("toastQueueCleared"));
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
      try {
        const res = await clientRef.current.reorderQueue(
          orderedIds,
          snapshotRef.current?.queueRevision
        );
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
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-lg font-bold tracking-tight text-white">
                  {snapshot?.roomName || t("appName")}
                </h1>
                <span
                  title={connStatus === "connected" ? t("connected") : t("connecting")}
                  className={`inline-flex h-2 w-2 shrink-0 rounded-full ${
                    connStatus === "connected"
                      ? "bg-emerald-400"
                      : connStatus === "offline"
                        ? "bg-red-400"
                        : "animate-pulse bg-amber-400"
                  }`}
                />
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs font-medium text-white/55">
                {displayRoomCode && (
                  <span className="tabular-nums">
                    {t("roomCodeLabel")} · {formatRoomCode(displayRoomCode)}
                  </span>
                )}
                {snapshot && (
                  <span className="inline-flex items-center gap-1 text-white/45">
                    <Users className="h-3 w-3" />
                    <span className="tabular-nums">
                      {activeMemberCount} {t("listeners")}
                    </span>
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <GlassButton
                size="sm"
                variant="glass"
                onClick={() => setLocale(locale === "en" ? "id" : "en")}
                aria-label="Toggle language"
              >
                <Globe className="h-3.5 w-3.5" />
                <span className="uppercase">{locale}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant="glass"
                onClick={() => setQrOpen(true)}
                aria-label={t("shareRoom")}
              >
                <QrCode className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("shareRoom")}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant={isPrivileged ? "primary" : "glass"}
                onClick={() => setHostDrawerOpen(true)}
                aria-label={t("hostControls")}
              >
                {isPrivileged ? (
                  <Crown className="h-3.5 w-3.5" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">{t("hostControls")}</span>
              </GlassButton>
              <GlassButton
                size="sm"
                variant="ghost"
                onClick={handleLeave}
                aria-label={t("leaveRoom")}
              >
                <LogOut className="h-3.5 w-3.5" />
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
            <div className="mb-4 grid grid-cols-2 gap-1 rounded-full border border-white/15 bg-white/[0.06] p-1 text-xs lg:hidden">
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
                className={`${mobileView === "queue" ? "block" : "hidden"} lg:col-span-7 lg:block`}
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
                onSelectDevice={async (deviceId) => {
                  if (!clientRef.current) return;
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
                    showToast(t("toastSpeakerSwitched"));
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onUpdatePermissions={async (patch: Partial<Permissions>) => {
                  if (!clientRef.current) return;
                  try {
                    const res = await clientRef.current.updatePermissions(patch);
                    setSnapshot((prev) =>
                      prev ? { ...prev, permissions: res.permissions } : prev
                    );
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onManageMember={async (memberId, action) => {
                  if (!clientRef.current) return;
                  try {
                    const res = await clientRef.current.manageMember(memberId, action);
                    setSnapshot((prev) =>
                      prev ? { ...prev, members: res.members } : prev
                    );
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onTransferHost={async (targetMemberId) => {
                  if (!clientRef.current) return;
                  try {
                    const res = await clientRef.current.transferHost(targetMemberId);
                    setSnapshot((prev) =>
                      prev ? { ...prev, members: res.members } : prev
                    );
                  } catch (err) {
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

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Crown,
  Globe,
  Lock,
  LogOut,
  QrCode,
  Search,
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [hostDrawerOpen, setHostDrawerOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const clientRef = useRef<HostClient | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastReResolveAtRef = useRef<number>(0);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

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
      .catch(() => {
        // WebSocket / SSE subscription will retry and deliver snapshot
      });

    const unsubscribe = client.subscribe({
      onStatusChange: setConnStatus,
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
      onQueueUpdated: (payload) =>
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
        ),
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
  }, [session?.tunnelUrl, session?.token, session?.memberId]);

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

  const handleLeave = () => {
    clearStoredSession();
    setSession(null);
    setSnapshot(null);
    window.history.replaceState(null, "", "/");
  };

  const handleSearch = useCallback(async (q: string) => {
    if (!clientRef.current) return [];
    return clientRef.current.search(q);
  }, []);

  const handleEnqueue = async (track: TrackResult) => {
    if (!clientRef.current) return;
    try {
      const res = await clientRef.current.addToQueue(track);
      showToast(
        res.item.status === "pending_approval"
          ? t("toastTrackPending")
          : t("toastTrackQueued")
      );
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
      throw err;
    }
  };

  const handleVerifyPin = async (pin: string) => {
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
  };

  const displayRoomCode = snapshot?.roomCode ?? session?.code ?? null;
  const activeMemberCount = snapshot ? Object.keys(snapshot.members).length : 1;
  const isPrivileged = session?.role === "host" || session?.role === "cohost";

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
        <div className="mx-auto flex min-h-dvh max-w-6xl flex-col px-4 pb-24 pt-4 sm:px-6 lg:pb-10">
          {/* Top Glass Header */}
          <header className="mb-5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h1 className="truncate text-lg font-bold tracking-tight text-white">
                {snapshot?.roomName || t("appName")}
              </h1>
              {displayRoomCode && (
                <p className="tabular-nums text-xs font-medium text-white/55">
                  {t("roomCodeLabel")} · {formatRoomCode(displayRoomCode)}
                </p>
              )}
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
                className="mb-4 flex items-center justify-center gap-2 rounded-full border border-amber-300/25 bg-amber-500/15 px-4 py-2 text-xs font-medium text-amber-100 backdrop-blur-xl"
              >
                <WifiOff className="h-3.5 w-3.5" />
                <span>
                  {connStatus === "offline" ? t("offlineBanner") : t("reconnecting")}
                </span>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Main 2-Column Responsive Stage */}
          {snapshot ? (
            <main className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="lg:col-span-5">
                <NowPlayingHero
                  nowPlaying={snapshot.nowPlaying}
                  activeDeviceName={snapshot.activeDeviceName}
                  permissions={snapshot.permissions}
                  role={session.role}
                  memberId={session.memberId}
                  activeMemberCount={activeMemberCount}
                  onPlaybackAction={async (action, payload) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.playbackAction(action, payload);
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onVoteSkip={async () => {
                    if (!clientRef.current) return;
                    try {
                      const res = await clientRef.current.voteSkip();
                      if (res.skipped) showToast(t("toastSkipped"));
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                />
              </div>

              <div className="lg:col-span-7">
                <QueueDrawer
                  queue={snapshot.queue}
                  autoplayPreview={snapshot.autoplayPreview ?? []}
                  members={snapshot.members}
                  permissions={snapshot.permissions}
                  role={session.role}
                  memberId={session.memberId}
                  onApprove={async (itemId) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.approveQueueItem(itemId);
                      showToast(t("toastTrackApproved"));
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onReject={async (itemId) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.updateQueueItem(itemId, "reject");
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onRemove={async (itemId) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.removeQueueItem(itemId);
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onPlayNext={async (itemId) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.updateQueueItem(itemId, "play_next");
                      showToast(t("toastTrackMovedNext"));
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onClearQueue={async () => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.clearQueue(false);
                      showToast(t("toastQueueCleared"));
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                    }
                  }}
                  onReorder={async (orderedIds) => {
                    if (!clientRef.current) return;
                    try {
                      await clientRef.current.reorderQueue(orderedIds, snapshot.queueRevision);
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
                  }}
                />
              </div>
            </main>
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-white/55">
              {t("joiningButton")}
            </div>
          )}

          {/* Floating Search Command Pill */}
          <div className="fixed bottom-5 left-1/2 z-30 w-[calc(100%-2rem)] max-w-md -translate-x-1/2">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="flex w-full items-center gap-3 rounded-full border border-white/20 bg-neutral-900/70 px-5 py-3.5 text-left text-sm text-white/70 shadow-glass backdrop-blur-2xl transition hover:border-white/35 hover:bg-neutral-900/85 hover:text-white"
            >
              <Search className="h-4 w-4 text-white/60" />
              <span>{t("searchPlaceholder")}</span>
            </button>
          </div>

          {snapshot && (
            <>
              <SearchSheet
                open={searchOpen}
                onClose={() => setSearchOpen(false)}
                onSearch={handleSearch}
                onEnqueue={handleEnqueue}
                permissions={snapshot.permissions}
                role={session.role}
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
                    await clientRef.current.selectDevice(deviceId);
                    showToast(t("toastSpeakerSwitched"));
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onUpdatePermissions={async (patch: Partial<Permissions>) => {
                  if (!clientRef.current) return;
                  try {
                    await clientRef.current.updatePermissions(patch);
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onManageMember={async (memberId, action) => {
                  if (!clientRef.current) return;
                  try {
                    await clientRef.current.manageMember(memberId, action);
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : t("errActionFailed"));
                  }
                }}
                onTransferHost={async (targetMemberId) => {
                  if (!clientRef.current) return;
                  try {
                    await clientRef.current.transferHost(targetMemberId);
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
            className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full border border-white/20 bg-neutral-900/85 px-4 py-2 text-xs font-medium text-white shadow-glass backdrop-blur-2xl"
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default App;

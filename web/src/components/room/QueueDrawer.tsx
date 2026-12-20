import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Reorder, useDragControls } from "framer-motion";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Check,
  ListMusic,
  Loader2,
  Lock,
  Menu,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useT } from "../../i18n";
import type {
  AutoplayTrack,
  Member,
  Permissions,
  QueueItem,
  Role,
  TrackResult,
} from "../../types/openjam";

interface QueueDrawerProps {
  queue: QueueItem[];
  autoplayPreview: AutoplayTrack[];
  members: Record<string, Member>;
  permissions: Permissions;
  role: Role;
  memberId: string;
  nowPlayingUri: string | null;
  isMuted?: boolean;
  onSearch: (query: string, signal?: AbortSignal) => Promise<TrackResult[]>;
  onEnqueue: (track: TrackResult) => Promise<void>;
  onApprove: (itemId: string) => Promise<void>;
  onReject: (itemId: string) => Promise<void>;
  onRemove: (itemId: string) => Promise<void>;
  onPlayNext: (itemId: string) => Promise<void>;
  onMove: (itemId: string, targetIndex: number) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onReorder: (orderedIds: string[]) => Promise<void>;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

interface TrackRowContentProps {
  item: QueueItem;
  isPending: boolean;
  indexInUnlocked: number;
  totalUnlocked: number;
  adderName: string;
  isPrivileged: boolean;
  canReorder: boolean;
  canDelete: boolean;
  isOptimistic: boolean;
  onDragHandlePointerDown?: (e: React.PointerEvent) => void;
  onApprove: (itemId: string) => void;
  onReject: (itemId: string) => void;
  onRemove: (itemId: string) => void;
  onPlayNext: (itemId: string) => void;
  onMove: (itemId: string, targetIndex: number) => void;
}

const TrackRowContent = memo(function TrackRowContent({
  item,
  isPending,
  indexInUnlocked,
  totalUnlocked,
  adderName,
  isPrivileged,
  canReorder,
  canDelete,
  isOptimistic,
  onDragHandlePointerDown,
  onApprove,
  onReject,
  onRemove,
  onPlayNext,
  onMove,
}: TrackRowContentProps) {
  const { t } = useT();
  const isLocked = item.status === "locked" || item.status === "dispatched";
  const canPlayNext = isPrivileged && !isPending && !isLocked && !isOptimistic && indexInUnlocked > 0;
  const canMoveUp = canReorder && !isPending && !isLocked && !isOptimistic && indexInUnlocked > 0;
  const canMoveDown =
    canReorder &&
    !isPending &&
    !isLocked &&
    !isOptimistic &&
    indexInUnlocked >= 0 &&
    indexInUnlocked < totalUnlocked - 1;

  const stopDrag = (e: React.PointerEvent) => {
    e.stopPropagation();
  };

  return (
    <div
      className={`group flex items-center gap-3 rounded-xl px-1.5 py-2 transition-colors hover:bg-white/[0.08] ${
        isOptimistic ? "opacity-80" : ""
      }`}
    >
      <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-white/10 shadow-sm">
        {item.albumArtUrl ? (
          <img
            src={item.albumArtUrl}
            alt={item.title || t("unknownTrack")}
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <ListMusic className="h-4 w-4 text-white/35" />
          </div>
        )}
        {isLocked && (
          <div
            className="absolute inset-0 flex items-center justify-center bg-black/45"
            title={t("lockedOnSpeaker")}
          >
            <Lock className="h-3.5 w-3.5 text-emerald-300" />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-[15px] font-semibold text-white">
            {item.title || t("unknownTrack")}
          </p>
          {isLocked && (
            <span className="shrink-0 rounded-full bg-emerald-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200">
              {t("lockedOnSpeaker")}
            </span>
          )}
        </div>
        <p className="truncate text-[13px] text-white/70">
          {item.artist || t("unknownArtist")}
          <span className="text-white/45">
            {" "}
            · {adderName}
          </span>
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-0.5" onPointerDown={stopDrag}>
        {isPending && isPrivileged && !isOptimistic && (
          <>
            <button
              type="button"
              onClick={() => onApprove(item.id)}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/30 text-emerald-100 transition hover:bg-emerald-500/45"
              aria-label={t("approve")}
              title={t("approve")}
            >
              <Check className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => onReject(item.id)}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-red-500/25 text-red-100 transition hover:bg-red-500/40"
              aria-label={t("reject")}
              title={t("reject")}
            >
              <X className="h-4 w-4" />
            </button>
          </>
        )}
        {canMoveUp && (
          <button
            type="button"
            onClick={() => onMove(item.id, indexInUnlocked - 1)}
            className="hidden h-7 w-7 items-center justify-center rounded-full text-white/45 transition hover:bg-white/15 hover:text-white sm:flex"
            aria-label={t("moveUp")}
            title={t("moveUp")}
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
        )}
        {canMoveDown && (
          <button
            type="button"
            onClick={() => onMove(item.id, indexInUnlocked + 1)}
            className="hidden h-7 w-7 items-center justify-center rounded-full text-white/45 transition hover:bg-white/15 hover:text-white sm:flex"
            aria-label={t("moveDown")}
            title={t("moveDown")}
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
        )}
        {canPlayNext && (
          <button
            type="button"
            onClick={() => onPlayNext(item.id)}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/50 transition hover:bg-white/15 hover:text-white"
            aria-label={t("playNext")}
            title={t("playNext")}
          >
            <ArrowUpToLine className="h-3.5 w-3.5" />
          </button>
        )}
        {!isOptimistic &&
          ((!isPending && canDelete) || (isPending && !isPrivileged && canDelete)) && (
            <button
              type="button"
              onClick={() => onRemove(item.id)}
              className="flex h-7 w-7 items-center justify-center rounded-full text-white/45 transition hover:bg-white/15 hover:text-red-200"
              aria-label={t("remove")}
              title={t("remove")}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
      </div>

      {/* Apple Music-style right-aligned drag handle */}
      {!isPending && !isLocked && canReorder && (
        <button
          type="button"
          onPointerDown={onDragHandlePointerDown}
          disabled={isOptimistic}
          className="flex h-8 w-7 shrink-0 touch-none cursor-grab items-center justify-center rounded-lg text-white/45 transition-colors hover:text-white/85 active:cursor-grabbing disabled:opacity-35"
          aria-label="Drag to reorder"
        >
          <Menu className="h-4 w-4" />
        </button>
      )}
    </div>
  );
});

interface DraggableQueueRowProps extends Omit<TrackRowContentProps, "onDragHandlePointerDown"> {
  onDragEnd: () => void;
}

const DraggableQueueRow = memo(function DraggableQueueRow({
  onDragEnd,
  ...rowProps
}: DraggableQueueRowProps) {
  const dragControls = useDragControls();
  return (
    <Reorder.Item
      value={rowProps.item}
      dragListener={false}
      dragControls={dragControls}
      onDragEnd={onDragEnd}
      className="list-none"
    >
      <TrackRowContent
        {...rowProps}
        onDragHandlePointerDown={(e) => {
          e.preventDefault();
          dragControls.start(e);
        }}
      />
    </Reorder.Item>
  );
});

export const QueueDrawer = memo(function QueueDrawer({
  queue,
  autoplayPreview,
  members,
  permissions,
  role,
  memberId,
  nowPlayingUri,
  isMuted = false,
  onSearch,
  onEnqueue,
  onApprove,
  onReject,
  onRemove,
  onPlayNext,
  onMove,
  onClearQueue,
  onReorder,
}: QueueDrawerProps) {
  const { t } = useT();
  const [tab, setTab] = useState<"up_next" | "pending">("up_next");
  const [confirmingClear, setConfirmingClear] = useState(false);

  // Inline search state (replaces floating SearchSheet modal)
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TrackResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [recentlyAddedUri, setRecentlyAddedUri] = useState<string | null>(null);
  const cacheRef = useRef<Map<string, TrackResult[]>>(new Map());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const recentTimerRef = useRef<number | null>(null);

  const isPrivileged = role === "host" || role === "cohost";
  const canReorder = isPrivileged || permissions.allowGuestReorder;
  const queueingBlockedReason = !isPrivileged
    ? isMuted
      ? t("youAreMuted")
      : !permissions.allowGuestQueue
        ? t("queueDisabled")
        : null
    : null;

  const lockedItems = queue.filter((i) => i.status === "locked" || i.status === "dispatched");
  const unlockedItems = queue.filter((i) => i.status === "queued");
  const pending = queue.filter((i) => i.status === "pending_approval");
  const showPendingTab = permissions.requireApproval || pending.length > 0;
  const upNextCount = lockedItems.length + unlockedItems.length;

  const guestOwnedCount = queue.filter((i) => i.addedBy === memberId).length;
  const queuedUriSet = useMemo(() => new Set(queue.map((i) => i.trackUri)), [queue]);
  const queuedStatusByUri = useMemo(() => {
    const map = new Map<string, QueueItem["status"]>();
    for (const item of queue) {
      map.set(item.trackUri, item.status);
    }
    return map;
  }, [queue]);

  // Debounced inline Spotify search with LRU cache
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setSearching(false);
      return;
    }

    const cacheKey = trimmed.toLowerCase();
    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      setResults(cached);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const tracks = await onSearch(trimmed, controller.signal);
        if (!controller.signal.aborted) {
          cacheRef.current.set(cacheKey, tracks);
          if (cacheRef.current.size > 40) {
            const firstKey = cacheRef.current.keys().next().value;
            if (firstKey) cacheRef.current.delete(firstKey);
          }
          setResults(tracks);
        }
      } catch {
        if (!controller.signal.aborted) setResults([]);
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 260);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, onSearch]);

  // Keep local drag state AND hold it while an async reorder request is in flight
  const [localUnlocked, setLocalUnlocked] = useState<QueueItem[]>(unlockedItems);
  const isDraggingRef = useRef(false);
  const pendingReorderRef = useRef(false);
  const dirtyOrderRef = useRef<string[] | null>(null);

  useEffect(() => {
    if (!isDraggingRef.current && !pendingReorderRef.current) {
      setLocalUnlocked(unlockedItems);
    }
  }, [queue]);

  useEffect(() => {
    if (!confirmingClear) return;
    const timer = window.setTimeout(() => setConfirmingClear(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmingClear]);

  const handleDragReorder = (nextOrder: QueueItem[]) => {
    isDraggingRef.current = true;
    setLocalUnlocked(nextOrder);
    dirtyOrderRef.current = [...lockedItems, ...nextOrder].map((i) => i.id);
  };

  const handleDragEnd = () => {
    isDraggingRef.current = false;
    const pendingOrder = dirtyOrderRef.current;
    dirtyOrderRef.current = null;
    if (!pendingOrder) return;

    const currentOrder = [...lockedItems, ...unlockedItems].map((i) => i.id);
    if (
      pendingOrder.length === currentOrder.length &&
      pendingOrder.every((id, idx) => id === currentOrder[idx])
    ) {
      return;
    }

    pendingReorderRef.current = true;
    void onReorder(pendingOrder)
      .catch(() => {
        setLocalUnlocked(unlockedItems);
      })
      .finally(() => {
        pendingReorderRef.current = false;
      });
  };

  const handleConfirmClear = () => {
    setConfirmingClear(false);
    void onClearQueue();
  };

  const handleRequestTrack = (track: TrackResult) => {
    if (queueingBlockedReason) return;
    setRecentlyAddedUri(track.trackUri);
    if (recentTimerRef.current !== null) {
      window.clearTimeout(recentTimerRef.current);
    }
    recentTimerRef.current = window.setTimeout(() => setRecentlyAddedUri(null), 900);
    void onEnqueue(track).catch(() => {
      setRecentlyAddedUri((cur) => (cur === track.trackUri ? null : cur));
    });
  };

  const handleAddAutoplay = (track: AutoplayTrack) => {
    handleRequestTrack({
      trackUri: track.trackUri,
      title: track.title || t("unknownTrack"),
      artist: track.artist || t("unknownArtist"),
      albumArtUrl: track.albumArtUrl,
      durationMs: track.durationMs,
      isExplicit: false,
    });
  };

  const resolveRowProps = (item: QueueItem, isPending: boolean, indexInUnlocked = -1) => {
    const isLocked = item.status === "locked" || item.status === "dispatched";
    const adderName =
      item.addedBy === "__spotify__"
        ? t("addedBySpotify")
        : members[item.addedBy]?.displayName || t("unknownGuest");
    const canDelete =
      isPrivileged ||
      (!isLocked && permissions.allowGuestDeleteOwn && item.addedBy === memberId);

    return {
      item,
      isPending,
      indexInUnlocked,
      totalUnlocked: localUnlocked.length,
      adderName,
      isPrivileged,
      canReorder,
      canDelete,
      isOptimistic: item.id.startsWith("opt-"),
      onApprove: (id: string) => void onApprove(id),
      onReject: (id: string) => void onReject(id),
      onRemove: (id: string) => void onRemove(id),
      onPlayNext: (id: string) => void onPlayNext(id),
      onMove: (id: string, idx: number) => void onMove(id, idx),
    };
  };

  const isSearchingMode = Boolean(query.trim());

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Inline Apple Music-style Search Bar right at the top of Queue */}
      <div className="mb-3 shrink-0">
        <div
          className={`flex items-center gap-2.5 rounded-2xl bg-white/[0.15] px-4 py-3 backdrop-blur-md transition focus-within:bg-white/[0.20] ${
            queueingBlockedReason ? "opacity-70" : ""
          }`}
        >
          {queueingBlockedReason ? (
            <Lock className="h-4 w-4 shrink-0 text-amber-200/90" />
          ) : (
            <Search className="h-4 w-4 shrink-0 text-white/65" />
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            disabled={Boolean(queueingBlockedReason)}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={queueingBlockedReason || t("searchPlaceholder")}
            className="w-full bg-transparent text-base text-white placeholder:text-white/60 outline-none disabled:cursor-not-allowed"
          />
          {searching && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-white/65" />}
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setResults([]);
                inputRef.current?.focus();
              }}
              aria-label={t("clearSearch")}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/15 text-white/80 transition hover:bg-white/25 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Inline Search Results Mode */}
      {isSearchingMode ? (
        <div className="apple-scroll-fade min-h-0 flex-1 overflow-y-auto pr-0.5 pb-4">
          {!searching && results.length === 0 ? (
            <p className="py-12 text-center text-sm text-white/55">{t("searchNoResults")}</p>
          ) : (
            <div className="divide-y divide-white/[0.08]">
              {results.map((track) => {
                const blocked =
                  !isPrivileged && permissions.blockExplicit && track.isExplicit;
                const queueStatus = queuedStatusByUri.get(track.trackUri);
                const isPlayingNow = nowPlayingUri === track.trackUri;
                const isDuplicateBlocked =
                  !permissions.allowDuplicateTracks &&
                  (Boolean(queueStatus) || isPlayingNow);
                const showAddedFlash = recentlyAddedUri === track.trackUri;

                return (
                  <div
                    key={track.trackUri}
                    className="flex items-center gap-3 rounded-xl px-1.5 py-2.5 transition-colors hover:bg-white/[0.08]"
                  >
                    <img
                      src={track.albumArtUrl}
                      alt={track.title}
                      loading="lazy"
                      className="h-12 w-12 shrink-0 rounded-xl object-cover shadow-sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="truncate text-[15px] font-semibold text-white">
                          {track.title}
                        </p>
                        {track.isExplicit && (
                          <span className="shrink-0 rounded bg-white/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white/80">
                            E
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[13px] text-white/70">
                        {track.artist}{" "}
                        <span className="tabular-nums text-white/45">
                          · {formatDuration(track.durationMs)}
                        </span>
                      </p>
                    </div>

                    {blocked ? (
                      <span
                        title={t("explicitBlockedHint")}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] text-white/55"
                      >
                        <Lock className="h-3 w-3" />
                        <span>{t("explicitBlocked")}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isDuplicateBlocked || Boolean(queueingBlockedReason)}
                        onClick={() => handleRequestTrack(track)}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold transition active:scale-95 disabled:opacity-65 ${
                          isDuplicateBlocked || showAddedFlash
                            ? "bg-emerald-400/25 text-emerald-100"
                            : "bg-white text-neutral-950 hover:bg-white/90"
                        }`}
                      >
                        {isDuplicateBlocked || showAddedFlash ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Plus className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {isPlayingNow && isDuplicateBlocked
                            ? t("currentlyPlaying")
                            : queueStatus === "pending_approval" &&
                                (isDuplicateBlocked || showAddedFlash)
                              ? t("requestedForApproval")
                              : isDuplicateBlocked || showAddedFlash
                                ? t("addedToQueue")
                                : t("addToQueue")}
                        </span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Section Header (Apple Music Continue Playing style) */}
          <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2">
              <h3 className="text-lg font-bold tracking-tight text-white">{t("upNext")}</h3>
              {!isPrivileged && permissions.allowGuestQueue && (
                <span className="tabular-nums rounded-full bg-white/[0.12] px-2 py-0.5 text-[11px] font-medium text-white/75">
                  {guestOwnedCount}/{permissions.maxQueuedPerGuest}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isPrivileged && tab === "up_next" && unlockedItems.length > 0 && (
                confirmingClear ? (
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={handleConfirmClear}
                      className="rounded-full bg-red-500/85 px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-red-500"
                    >
                      {t("confirmClearQueue")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingClear(false)}
                      className="rounded-full bg-white/[0.14] px-2.5 py-1 text-xs text-white/80 hover:text-white"
                    >
                      {t("cancel")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmingClear(true)}
                    className="rounded-full bg-white/[0.12] px-2.5 py-1 text-xs font-medium text-white/75 transition hover:bg-red-500/25 hover:text-red-100"
                  >
                    {t("clearQueue")}
                  </button>
                )
              )}

              {showPendingTab && (
                <div className="inline-flex rounded-full bg-white/[0.12] p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setTab("up_next")}
                    className={`rounded-full px-2.5 py-1 font-semibold transition ${
                      tab === "up_next"
                        ? "bg-white text-neutral-950"
                        : "text-white/70 hover:text-white"
                    }`}
                  >
                    {t("upNext")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("pending")}
                    className={`tabular-nums rounded-full px-2.5 py-1 font-semibold transition ${
                      tab === "pending"
                        ? "bg-white text-neutral-950"
                        : "text-white/70 hover:text-white"
                    }`}
                  >
                    {t("pendingTab")} ({pending.length})
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Borderless Scrollable Queue List */}
          <div className="apple-scroll-fade min-h-0 flex-1 overflow-y-auto pr-0.5 pb-4">
            {tab === "pending" ? (
              pending.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center text-white/55">
                  <p className="text-sm">{t("pendingEmpty")}</p>
                </div>
              ) : (
                <div className="divide-y divide-white/[0.08]">
                  {pending.map((item) => (
                    <TrackRowContent key={item.id} {...resolveRowProps(item, true)} />
                  ))}
                </div>
              )
            ) : (
              <div>
                {upNextCount === 0 ? (
                  <div className="flex flex-col items-center justify-center py-10 text-center">
                    <ListMusic className="mb-2.5 h-8 w-8 text-white/30" />
                    <p className="text-sm font-semibold text-white/80">{t("queueEmpty")}</p>
                    <p className="mt-1 text-xs text-white/55">{t("queueEmptyHint")}</p>
                  </div>
                ) : (
                  <div className="divide-y divide-white/[0.08]">
                    {lockedItems.map((item) => (
                      <TrackRowContent key={item.id} {...resolveRowProps(item, false)} />
                    ))}

                    {canReorder ? (
                      <Reorder.Group
                        axis="y"
                        values={localUnlocked}
                        onReorder={handleDragReorder}
                        className="divide-y divide-white/[0.08]"
                      >
                        {localUnlocked.map((item, idx) => (
                          <DraggableQueueRow
                            key={item.id}
                            {...resolveRowProps(item, false, idx)}
                            onDragEnd={handleDragEnd}
                          />
                        ))}
                      </Reorder.Group>
                    ) : (
                      <div className="divide-y divide-white/[0.08]">
                        {localUnlocked.map((item, idx) => (
                          <TrackRowContent
                            key={item.id}
                            {...resolveRowProps(item, false, idx)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {autoplayPreview.length > 0 && (
                  <div className="pt-5">
                    <p className="mb-2 px-1 text-xs font-semibold text-white/55">
                      {t("autoplayFromSpotify")}
                    </p>
                    <div className="divide-y divide-white/[0.06] opacity-85">
                      {autoplayPreview.slice(0, 6).map((track, idx) => {
                        const alreadyQueued =
                          !permissions.allowDuplicateTracks && queuedUriSet.has(track.trackUri);
                        return (
                          <div
                            key={`${track.trackUri}-${idx}`}
                            className="flex items-center gap-3 rounded-xl px-1.5 py-2 transition-colors hover:bg-white/[0.06]"
                          >
                            <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-white/10">
                              {track.albumArtUrl ? (
                                <img
                                  src={track.albumArtUrl}
                                  alt={track.title || t("unknownTrack")}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <div className="flex h-full w-full items-center justify-center">
                                  <ListMusic className="h-3.5 w-3.5 text-white/35" />
                                </div>
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-white/90">
                                {track.title || t("unknownTrack")}
                              </p>
                              <p className="truncate text-xs text-white/55">
                                {track.artist || t("unknownArtist")}
                              </p>
                            </div>
                            <span className="tabular-nums text-[11px] text-white/45">
                              {formatDuration(track.durationMs)}
                            </span>
                            {(isPrivileged || permissions.allowGuestQueue) && !queueingBlockedReason && (
                              <button
                                type="button"
                                disabled={alreadyQueued}
                                onClick={() => handleAddAutoplay(track)}
                                title={t("addFromAutoplay")}
                                aria-label={t("addFromAutoplay")}
                                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/[0.14] text-white/80 transition hover:bg-white/[0.26] hover:text-white disabled:opacity-45"
                              >
                                {alreadyQueued ? (
                                  <Check className="h-3.5 w-3.5 text-emerald-300" />
                                ) : (
                                  <Plus className="h-3.5 w-3.5" />
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
});

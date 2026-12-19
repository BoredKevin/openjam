import { memo, useEffect, useRef, useState } from "react";
import { Reorder, useDragControls } from "framer-motion";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Check,
  GripVertical,
  ListMusic,
  Loader2,
  Lock,
  Plus,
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
import { GlassCard } from "../glass/GlassCard";

interface QueueDrawerProps {
  queue: QueueItem[];
  autoplayPreview: AutoplayTrack[];
  members: Record<string, Member>;
  permissions: Permissions;
  role: Role;
  memberId: string;
  onApprove: (itemId: string) => Promise<void>;
  onReject: (itemId: string) => Promise<void>;
  onRemove: (itemId: string) => Promise<void>;
  onPlayNext: (itemId: string) => Promise<void>;
  onMove: (itemId: string, targetIndex: number) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onReorder: (orderedIds: string[]) => Promise<void>;
  onEnqueueAutoplay?: (track: TrackResult) => Promise<void>;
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
  isBusy: boolean;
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
  isBusy,
  onDragHandlePointerDown,
  onApprove,
  onReject,
  onRemove,
  onPlayNext,
  onMove,
}: TrackRowContentProps) {
  const { t } = useT();
  const isLocked = item.status === "locked" || item.status === "dispatched";
  const canPlayNext = isPrivileged && !isPending && !isLocked && indexInUnlocked > 0;
  const canMoveUp = canReorder && !isPending && !isLocked && indexInUnlocked > 0;
  const canMoveDown =
    canReorder && !isPending && !isLocked && indexInUnlocked >= 0 && indexInUnlocked < totalUnlocked - 1;

  const stopDrag = (e: React.PointerEvent) => {
    e.stopPropagation();
  };

  return (
    <div
      className={`flex items-center gap-2.5 rounded-2xl border border-white/[0.09] bg-white/[0.05] p-2.5 transition-colors hover:bg-white/[0.09] ${
        isBusy ? "opacity-60" : ""
      }`}
    >
      {!isPending && !isLocked && canReorder && (
        <button
          type="button"
          onPointerDown={onDragHandlePointerDown}
          className="flex h-8 w-6 shrink-0 touch-none cursor-grab items-center justify-center rounded-lg text-white/40 transition-colors hover:bg-white/10 hover:text-white/75 active:cursor-grabbing"
          aria-label="Drag to reorder"
        >
          <GripVertical className="h-4 w-4" />
        </button>
      )}
      {isLocked && <Lock className="ml-1 h-3.5 w-3.5 shrink-0 text-emerald-300/80" />}

      <div className="h-11 w-11 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-white/5">
        {item.albumArtUrl ? (
          <img
            src={item.albumArtUrl}
            alt={item.title || t("unknownTrack")}
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <ListMusic className="h-4 w-4 text-white/30" />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-sm font-semibold text-white">
            {item.title || t("unknownTrack")}
          </p>
          {isLocked && (
            <span className="shrink-0 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-200">
              {t("lockedOnSpeaker")}
            </span>
          )}
        </div>
        <p className="truncate text-xs text-white/60">
          {item.artist || t("unknownArtist")}
        </p>
        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-white/45">
          <span className="truncate">
            {t("addedBy")} {adderName}
          </span>
          <span className="shrink-0 tabular-nums">· {formatDuration(item.durationMs)}</span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-0.5" onPointerDown={stopDrag}>
        {isBusy ? (
          <div className="flex h-8 w-8 items-center justify-center text-white/55">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : (
          <>
            {isPending && isPrivileged && (
              <>
                <button
                  type="button"
                  onClick={() => onApprove(item.id)}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/25 text-emerald-200 transition hover:bg-emerald-500/40"
                  aria-label={t("approve")}
                  title={t("approve")}
                >
                  <Check className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => onReject(item.id)}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-red-500/20 text-red-200 transition hover:bg-red-500/35"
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
                className="flex h-7 w-7 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-white"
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
                className="flex h-7 w-7 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-white"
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
                className="flex h-8 w-8 items-center justify-center rounded-full text-white/50 transition hover:bg-white/10 hover:text-white"
                aria-label={t("playNext")}
                title={t("playNext")}
              >
                <ArrowUpToLine className="h-4 w-4" />
              </button>
            )}
            {((!isPending && canDelete) || (isPending && !isPrivileged && canDelete)) && (
              <button
                type="button"
                onClick={() => onRemove(item.id)}
                className="flex h-8 w-8 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-red-300"
                aria-label={t("remove")}
                title={t("remove")}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </>
        )}
      </div>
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
  onApprove,
  onReject,
  onRemove,
  onPlayNext,
  onMove,
  onClearQueue,
  onReorder,
  onEnqueueAutoplay,
}: QueueDrawerProps) {
  const { t } = useT();
  const [tab, setTab] = useState<"up_next" | "pending">("up_next");
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [addingAutoplayUri, setAddingAutoplayUri] = useState<string | null>(null);

  const isPrivileged = role === "host" || role === "cohost";
  const canReorder = isPrivileged || permissions.allowGuestReorder;

  const lockedItems = queue.filter((i) => i.status === "locked" || i.status === "dispatched");
  const unlockedItems = queue.filter((i) => i.status === "queued");
  const pending = queue.filter((i) => i.status === "pending_approval");
  const showPendingTab = permissions.requireApproval || pending.length > 0;
  const upNextCount = lockedItems.length + unlockedItems.length;

  const guestOwnedCount = queue.filter((i) => i.addedBy === memberId).length;
  const queuedUriSet = new Set(queue.map((i) => i.trackUri));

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

  const runItemAction = async (itemId: string, fn: () => Promise<void>) => {
    if (busyIds[itemId]) return;
    setBusyIds((prev) => ({ ...prev, [itemId]: true }));
    try {
      await fn();
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[itemId];
        return next;
      });
    }
  };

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

  const handleConfirmClear = async () => {
    setClearing(true);
    setConfirmingClear(false);
    try {
      await onClearQueue();
    } finally {
      setClearing(false);
    }
  };

  const handleAddAutoplay = async (track: AutoplayTrack) => {
    if (!onEnqueueAutoplay || addingAutoplayUri === track.trackUri) return;
    setAddingAutoplayUri(track.trackUri);
    try {
      await onEnqueueAutoplay({
        trackUri: track.trackUri,
        title: track.title || t("unknownTrack"),
        artist: track.artist || t("unknownArtist"),
        albumArtUrl: track.albumArtUrl,
        durationMs: track.durationMs,
        isExplicit: false,
      });
    } catch {
      // toast handled by parent
    } finally {
      setAddingAutoplayUri(null);
    }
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
      isBusy: Boolean(busyIds[item.id]),
      onApprove: (id: string) => void runItemAction(id, () => onApprove(id)),
      onReject: (id: string) => void runItemAction(id, () => onReject(id)),
      onRemove: (id: string) => void runItemAction(id, () => onRemove(id)),
      onPlayNext: (id: string) => void runItemAction(id, () => onPlayNext(id)),
      onMove: (id: string, idx: number) => void runItemAction(id, () => onMove(id, idx)),
    };
  };

  return (
    <GlassCard className="flex h-full flex-col p-5 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold text-white">{t("upNext")}</h3>
          <span className="tabular-nums rounded-full bg-white/10 px-2 py-0.5 text-xs text-white/70">
            {upNextCount}
          </span>
          {!isPrivileged && permissions.allowGuestQueue && (
            <span className="tabular-nums rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-white/55">
              {t("quotaLabel")}: {guestOwnedCount}/{permissions.maxQueuedPerGuest}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isPrivileged && tab === "up_next" && unlockedItems.length > 0 && (
            confirmingClear ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => void handleConfirmClear()}
                  className="rounded-full bg-red-500/80 px-3 py-1 text-xs font-semibold text-white transition hover:bg-red-500"
                >
                  {t("confirmClearQueue")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingClear(false)}
                  className="rounded-full border border-white/15 bg-white/[0.06] px-2.5 py-1 text-xs text-white/70 hover:text-white"
                >
                  {t("cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={clearing}
                onClick={() => setConfirmingClear(true)}
                className="rounded-full border border-white/15 bg-white/[0.06] px-3 py-1 text-xs font-medium text-white/70 transition hover:bg-red-500/20 hover:text-red-200"
              >
                {clearing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t("clearQueue")}
              </button>
            )
          )}

          {showPendingTab && (
            <div className="inline-flex rounded-full border border-white/15 bg-black/25 p-1 text-xs">
              <button
                type="button"
                onClick={() => setTab("up_next")}
                className={`rounded-full px-3 py-1 font-medium transition ${
                  tab === "up_next" ? "bg-white text-neutral-950" : "text-white/65 hover:text-white"
                }`}
              >
                {t("upNext")}
              </button>
              <button
                type="button"
                onClick={() => setTab("pending")}
                className={`tabular-nums rounded-full px-3 py-1 font-medium transition ${
                  tab === "pending" ? "bg-white text-neutral-950" : "text-white/65 hover:text-white"
                }`}
              >
                {t("pendingTab")} ({pending.length})
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto pr-1">
        {tab === "pending" ? (
          pending.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center text-white/50">
              <p className="text-sm">{t("pendingEmpty")}</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {pending.map((item) => (
                <TrackRowContent key={item.id} {...resolveRowProps(item, true)} />
              ))}
            </div>
          )
        ) : (
          <div className="space-y-2.5">
            {upNextCount === 0 ? (
              <div className="flex flex-col items-center justify-center py-10 text-center">
                <ListMusic className="mb-3 h-8 w-8 text-white/25" />
                <p className="text-sm font-medium text-white/75">{t("queueEmpty")}</p>
                <p className="mt-1 text-xs text-white/45">{t("queueEmptyHint")}</p>
              </div>
            ) : (
              <>
                {lockedItems.map((item) => (
                  <TrackRowContent key={item.id} {...resolveRowProps(item, false)} />
                ))}

                {canReorder ? (
                  <Reorder.Group
                    axis="y"
                    values={localUnlocked}
                    onReorder={handleDragReorder}
                    className="space-y-2.5"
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
                  <div className="space-y-2.5">
                    {localUnlocked.map((item, idx) => (
                      <TrackRowContent
                        key={item.id}
                        {...resolveRowProps(item, false, idx)}
                      />
                    ))}
                  </div>
                )}
              </>
            )}

            {autoplayPreview.length > 0 && (
              <div className="pt-4">
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-white/40">
                  {t("autoplayFromSpotify")}
                </p>
                <div className="space-y-2 opacity-75">
                  {autoplayPreview.slice(0, 5).map((track, idx) => {
                    const alreadyQueued =
                      !permissions.allowDuplicateTracks && queuedUriSet.has(track.trackUri);
                    const isAdding = addingAutoplayUri === track.trackUri;
                    return (
                      <div
                        key={`${track.trackUri}-${idx}`}
                        className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-white/[0.03] p-2"
                      >
                        <div className="h-9 w-9 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-white/5">
                          {track.albumArtUrl ? (
                            <img
                              src={track.albumArtUrl}
                              alt={track.title || t("unknownTrack")}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center">
                              <ListMusic className="h-3.5 w-3.5 text-white/30" />
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-white/85">
                            {track.title || t("unknownTrack")}
                          </p>
                          <p className="truncate text-[11px] text-white/50">
                            {track.artist || t("unknownArtist")}
                          </p>
                        </div>
                        <span className="tabular-nums text-[11px] text-white/40">
                          {formatDuration(track.durationMs)}
                        </span>
                        {onEnqueueAutoplay && (isPrivileged || permissions.allowGuestQueue) && (
                          <button
                            type="button"
                            disabled={alreadyQueued || isAdding}
                            onClick={() => void handleAddAutoplay(track)}
                            title={t("addFromAutoplay")}
                            aria-label={t("addFromAutoplay")}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.07] text-white/70 transition hover:bg-white/20 hover:text-white disabled:opacity-40"
                          >
                            {isAdding ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : alreadyQueued ? (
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
    </GlassCard>
  );
});

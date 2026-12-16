import { useEffect, useRef, useState } from "react";
import { Reorder } from "framer-motion";
import {
  ArrowUpToLine,
  Check,
  GripVertical,
  ListMusic,
  Lock,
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
  onClearQueue: () => Promise<void>;
  onReorder: (orderedIds: string[]) => Promise<void>;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function QueueDrawer({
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
  onClearQueue,
  onReorder,
}: QueueDrawerProps) {
  const { t } = useT();
  const [tab, setTab] = useState<"up_next" | "pending">("up_next");
  const isPrivileged = role === "host" || role === "cohost";
  const canReorder = isPrivileged || permissions.allowGuestReorder;

  const lockedItems = queue.filter((i) => i.status === "locked" || i.status === "dispatched");
  const unlockedItems = queue.filter((i) => i.status === "queued");
  const pending = queue.filter((i) => i.status === "pending_approval");
  const showPendingTab = permissions.requireApproval || pending.length > 0;
  const upNextCount = lockedItems.length + unlockedItems.length;

  // Keep local drag state so Framer Motion drags smoothly and only commits on drop.
  const [localUnlocked, setLocalUnlocked] = useState<QueueItem[]>(unlockedItems);
  const isDraggingRef = useRef(false);
  const dirtyOrderRef = useRef<string[] | null>(null);

  useEffect(() => {
    if (!isDraggingRef.current) {
      setLocalUnlocked(unlockedItems);
    }
  }, [queue]);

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

    void onReorder(pendingOrder).catch(() => {
      setLocalUnlocked(unlockedItems);
    });
  };

  const renderTrackRow = (item: QueueItem, isPending: boolean, indexInUnlocked = -1) => {
    const isLocked = item.status === "locked" || item.status === "dispatched";
    const adderName =
      item.addedBy === "__spotify__"
        ? t("addedBySpotify")
        : members[item.addedBy]?.displayName || t("unknownGuest");
    const canDelete =
      isPrivileged ||
      (!isLocked && permissions.allowGuestDeleteOwn && item.addedBy === memberId);
    const canPlayNext = isPrivileged && !isPending && !isLocked && indexInUnlocked > 0;

    return (
      <div className="flex items-center gap-3 rounded-2xl border border-white/[0.09] bg-white/[0.05] p-2.5 transition-colors hover:bg-white/[0.09]">
        {!isPending && !isLocked && canReorder && (
          <GripVertical className="h-4 w-4 shrink-0 cursor-grab text-white/35 active:cursor-grabbing" />
        )}
        {isLocked && <Lock className="h-3.5 w-3.5 shrink-0 text-emerald-300/80" />}

        <div className="h-11 w-11 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-white/5">
          {item.albumArtUrl ? (
            <img
              src={item.albumArtUrl}
              alt={item.title || t("unknownTrack")}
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
            <span>
              {t("addedBy")} {adderName}
            </span>
            <span className="tabular-nums">· {formatDuration(item.durationMs)}</span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isPending && isPrivileged && (
            <>
              <button
                type="button"
                onClick={() => void onApprove(item.id)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/25 text-emerald-200 transition hover:bg-emerald-500/40"
                aria-label={t("approve")}
                title={t("approve")}
              >
                <Check className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => void onReject(item.id)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-red-500/20 text-red-200 transition hover:bg-red-500/35"
                aria-label={t("reject")}
                title={t("reject")}
              >
                <X className="h-4 w-4" />
              </button>
            </>
          )}
          {canPlayNext && (
            <button
              type="button"
              onClick={() => void onPlayNext(item.id)}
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
              onClick={() => void onRemove(item.id)}
              className="flex h-8 w-8 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-red-300"
              aria-label={t("remove")}
              title={t("remove")}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <GlassCard className="flex h-full flex-col p-5 sm:p-6">
      <div className="mb-4 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold text-white">{t("upNext")}</h3>
          <span className="tabular-nums rounded-full bg-white/10 px-2 py-0.5 text-xs text-white/70">
            {upNextCount}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isPrivileged && tab === "up_next" && unlockedItems.length > 0 && (
            <button
              type="button"
              onClick={() => void onClearQueue()}
              className="rounded-full border border-white/15 bg-white/[0.06] px-3 py-1 text-xs font-medium text-white/70 transition hover:bg-red-500/20 hover:text-red-200"
            >
              {t("clearQueue")}
            </button>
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
                <div key={item.id}>{renderTrackRow(item, true)}</div>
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
                  <div key={item.id}>{renderTrackRow(item, false)}</div>
                ))}

                {canReorder ? (
                  <Reorder.Group
                    axis="y"
                    values={localUnlocked}
                    onReorder={handleDragReorder}
                    className="space-y-2.5"
                  >
                    {localUnlocked.map((item, idx) => (
                      <Reorder.Item
                        key={item.id}
                        value={item}
                        onDragEnd={handleDragEnd}
                      >
                        {renderTrackRow(item, false, idx)}
                      </Reorder.Item>
                    ))}
                  </Reorder.Group>
                ) : (
                  <div className="space-y-2.5">
                    {localUnlocked.map((item, idx) => (
                      <div key={item.id}>{renderTrackRow(item, false, idx)}</div>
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
                <div className="space-y-2 opacity-65">
                  {autoplayPreview.slice(0, 5).map((track, idx) => (
                    <div
                      key={`${track.trackUri}-${idx}`}
                      className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-white/[0.03] p-2"
                    >
                      <div className="h-9 w-9 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-white/5">
                        {track.albumArtUrl ? (
                          <img
                            src={track.albumArtUrl}
                            alt={track.title || t("unknownTrack")}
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
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </GlassCard>
  );
}

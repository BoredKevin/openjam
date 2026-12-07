import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Loader2, Lock, Plus, Search, X } from "lucide-react";
import { useT } from "../../i18n";
import type { Permissions, Role, TrackResult } from "../../types/openjam";
import { GlassCard } from "../glass/GlassCard";

interface SearchSheetProps {
  open: boolean;
  onClose: () => void;
  onSearch: (query: string) => Promise<TrackResult[]>;
  onEnqueue: (track: TrackResult) => Promise<void>;
  permissions: Permissions;
  role: Role;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function SearchSheet({
  open,
  onClose,
  onSearch,
  onEnqueue,
  permissions,
  role,
}: SearchSheetProps) {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TrackResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [addedUris, setAddedUris] = useState<Record<string, boolean>>({});
  const [addingUri, setAddingUri] = useState<string | null>(null);

  const isPrivileged = role === "host" || role === "cohost";

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const tracks = await onSearch(trimmed);
        if (!cancelled) setResults(tracks);
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, open, onSearch]);

  const handleAdd = async (track: TrackResult) => {
    setAddingUri(track.trackUri);
    try {
      await onEnqueue(track);
      setAddedUris((prev) => ({ ...prev, [track.trackUri]: true }));
    } finally {
      setAddingUri(null);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 backdrop-blur-md sm:items-center sm:p-6"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: 28, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 320, damping: 30 }}
            className="w-full max-w-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <GlassCard variant="elevated" className="flex max-h-[82dvh] flex-col overflow-hidden">
              <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3.5">
                <Search className="h-4 w-4 shrink-0 text-white/55" />
                <input
                  type="text"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("searchPlaceholder")}
                  className="w-full bg-transparent text-sm text-white placeholder:text-white/40 outline-none"
                />
                {loading && <Loader2 className="h-4 w-4 animate-spin text-white/55" />}
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-white"
                  aria-label={t("close")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-3">
                {!query.trim() ? (
                  <p className="py-12 text-center text-sm text-white/45">
                    {t("searchPrompt")}
                  </p>
                ) : !loading && results.length === 0 ? (
                  <p className="py-12 text-center text-sm text-white/50">
                    {t("searchNoResults")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {results.map((track) => {
                      const blocked =
                        !isPrivileged && permissions.blockExplicit && track.isExplicit;
                      const isAdded = Boolean(addedUris[track.trackUri]);
                      const isAdding = addingUri === track.trackUri;

                      return (
                        <div
                          key={track.trackUri}
                          className="flex items-center gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.04] p-2.5 transition hover:bg-white/[0.09]"
                        >
                          <img
                            src={track.albumArtUrl}
                            alt={track.title}
                            className="h-11 w-11 shrink-0 rounded-xl border border-white/10 object-cover"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-sm font-semibold text-white">
                                {track.title}
                              </p>
                              {track.isExplicit && (
                                <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white/75">
                                  E
                                </span>
                              )}
                            </div>
                            <p className="truncate text-xs text-white/60">
                              {track.artist}{" "}
                              <span className="tabular-nums text-white/40">
                                · {formatDuration(track.durationMs)}
                              </span>
                            </p>
                          </div>

                          {blocked ? (
                            <span
                              title={t("explicitBlockedHint")}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-white/45"
                            >
                              <Lock className="h-3.5 w-3.5" />
                              <span>{t("explicitBlocked")}</span>
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={isAdding || isAdded}
                              onClick={() => void handleAdd(track)}
                              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                                isAdded
                                  ? "bg-emerald-500/25 text-emerald-200"
                                  : "bg-white text-neutral-950 hover:bg-white/90"
                              }`}
                            >
                              {isAdding ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : isAdded ? (
                                <Check className="h-3.5 w-3.5" />
                              ) : (
                                <Plus className="h-3.5 w-3.5" />
                              )}
                              <span>
                                {isAdded
                                  ? permissions.requireApproval && !isPrivileged
                                    ? t("requestedForApproval")
                                    : t("addedToQueue")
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
            </GlassCard>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

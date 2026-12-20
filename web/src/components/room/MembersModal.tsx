import { useEffect, useMemo } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Crown, FastForward, Users, X } from "lucide-react";
import { useT } from "../../i18n";
import type { Member } from "../../types/openjam";
import { GlassCard } from "../glass/GlassCard";

interface MembersModalProps {
  open: boolean;
  onClose: () => void;
  members: Record<string, Member>;
  currentMemberId: string;
  skipVotes: string[];
}

export function MembersModal({
  open,
  onClose,
  members,
  currentMemberId,
  skipVotes,
}: MembersModalProps) {
  const { t } = useT();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const skipVoteSet = useMemo(() => new Set(skipVotes), [skipVotes]);

  const sortedMembers = useMemo(() => {
    const list = Object.values(members).filter((m) => !m.isBanned);
    return list.sort((a, b) => {
      if (a.role === "host" && b.role !== "host") return -1;
      if (b.role === "host" && a.role !== "host") return 1;
      const aOnline = a.isOnline !== false;
      const bOnline = b.isOnline !== false;
      if (aOnline !== bOnline) return aOnline ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [members]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ type: "spring", stiffness: 340, damping: 28 }}
            className="w-full max-w-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <GlassCard variant="elevated" className="flex max-h-[82dvh] flex-col p-5">
              <div className="flex shrink-0 items-center justify-between gap-2 pb-3">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-white/75" />
                  <h2 className="text-sm font-semibold text-white">
                    {t("membersTitle")} ({sortedMembers.length})
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full p-1.5 text-white/60 transition hover:bg-white/10 hover:text-white"
                  aria-label={t("close")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="min-h-0 flex-1 divide-y divide-white/[0.08] overflow-y-auto pr-0.5">
                {sortedMembers.map((member) => {
                  const isHost = member.role === "host";
                  const votedSkip = skipVoteSet.has(member.memberId);
                  const isSelf = member.memberId === currentMemberId;
                  const isOffline = member.isOnline === false;
                  const initial = (member.displayName.trim()[0] || "?").toUpperCase();

                  return (
                    <div
                      key={member.memberId}
                      className={`flex items-center justify-between gap-3 py-2.5 ${
                        isOffline ? "opacity-55" : ""
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white shadow-sm"
                          style={{ backgroundColor: member.avatarColor || "#007AFF" }}
                        >
                          {initial}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-white">
                            {member.displayName}
                            {isSelf && (
                              <span className="ml-1.5 text-xs font-normal text-white/50">
                                ({t("youLabel")})
                              </span>
                            )}
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isHost && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-400/20 px-2 py-0.5 text-[11px] font-semibold text-amber-200">
                            <Crown className="h-3 w-3" />
                            <span>{t("roleHost")}</span>
                          </span>
                        )}
                        {votedSkip && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.16] px-2 py-0.5 text-[11px] font-semibold text-white/90">
                            <FastForward className="h-3 w-3" />
                            <span>{t("badgeVotedSkip")}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </GlassCard>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

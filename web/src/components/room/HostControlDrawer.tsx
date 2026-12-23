import React, { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowRightLeft,
  Ban,
  Check,
  Copy,
  Crown,
  Loader2,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Shield,
  Speaker,
  Trash2,
  UserMinus,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useT } from "../../i18n";
import type {
  BanRecord,
  Device,
  HandoffInitResponse,
  Member,
  Permissions,
  Role,
  SkipMode,
} from "../../types/openjam";
import { GlassButton, GlassCard } from "../glass/GlassCard";

interface HostControlDrawerProps {
  open: boolean;
  onClose: () => void;
  role: Role;
  permissions: Permissions;
  members: Record<string, Member>;
  bans: BanRecord[];
  activeDeviceId: string | null;
  onVerifyPin: (pin: string) => Promise<void>;
  onFetchDevices: () => Promise<Device[]>;
  onFetchBans: () => Promise<BanRecord[]>;
  onSelectDevice: (deviceId: string, deviceName?: string) => Promise<void>;
  onUpdatePermissions: (patch: Partial<Permissions>) => Promise<void>;
  onManageMember: (
    memberId: string,
    action: "promote" | "demote" | "kick" | "ban" | "mute" | "unmute",
    options?: { reason?: string; banIp?: boolean }
  ) => Promise<void>;
  onDeleteBan: (banId: string) => Promise<void>;
  onTransferHost: (targetMemberId: string) => Promise<void>;
  onInitHandoff: () => Promise<HandoffInitResponse | null>;
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2">
      <span className="text-sm text-white/85">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
          checked ? "bg-emerald-400" : "bg-white/15"
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-6 w-6 rounded-full bg-white shadow transition-transform ${
            checked ? "translate-x-5" : "translate-x-0"
          }`}
        />
      </button>
    </div>
  );
}

type ConfirmAction = {
  memberId: string;
  type: "transfer" | "kick" | "ban";
} | null;

export function HostControlDrawer({
  open,
  onClose,
  role,
  permissions,
  members,
  bans,
  activeDeviceId,
  onVerifyPin,
  onFetchDevices,
  onFetchBans,
  onSelectDevice,
  onUpdatePermissions,
  onManageMember,
  onDeleteBan,
  onTransferHost,
  onInitHandoff,
}: HostControlDrawerProps) {
  const { t } = useT();
  const isPrivileged = role === "host" || role === "cohost";

  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [moderationReason, setModerationReason] = useState("");
  const [banIpChecked, setBanIpChecked] = useState(false);
  const [deletingBanId, setDeletingBanId] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<HandoffInitResponse | null>(null);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const loadDevices = async () => {
    setLoadingDevices(true);
    try {
      const list = await onFetchDevices();
      setDevices(list);
    } finally {
      setLoadingDevices(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open && isPrivileged) {
      void loadDevices();
      void onFetchBans();
    }
    if (!open) {
      setConfirmAction(null);
      setModerationReason("");
      setBanIpChecked(false);
      setCopiedCmd(false);
    }
  }, [open, isPrivileged]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin.trim()) return;
    setVerifying(true);
    setPinError(null);
    try {
      await onVerifyPin(pin.trim());
      setPin("");
    } catch (err) {
      const status = (err as { status?: number }).status;
      setPinError(status === 429 ? t("pinLockedOut") : t("invalidPin"));
    } finally {
      setVerifying(false);
    }
  };

  const handleSelectSpeaker = (deviceId: string, deviceName: string) => {
    const prevDevices = devices;
    setDevices((prev) => prev.map((d) => ({ ...d, isActive: d.id === deviceId })));
    void onSelectDevice(deviceId, deviceName).catch(() => {
      setDevices(prevDevices);
    });
  };

  const handleGenerateHandoff = async () => {
    setHandoffLoading(true);
    setCopiedCmd(false);
    try {
      const res = await onInitHandoff();
      if (res) setHandoff(res);
    } finally {
      setHandoffLoading(false);
    }
  };

  const handleCopyCommand = async () => {
    if (!handoff) return;
    try {
      await navigator.clipboard.writeText(handoff.cliCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore clipboard failures
    }
  };

  const memberList = Object.values(members);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 backdrop-blur-sm sm:items-center sm:p-6"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 18, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 340, damping: 30 }}
            className="w-full max-w-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <GlassCard variant="elevated" className="flex max-h-[85dvh] flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
                <div className="flex items-center gap-2">
                  {isPrivileged ? (
                    <Crown className="h-4 w-4 text-amber-300" />
                  ) : (
                    <Lock className="h-4 w-4 text-white/70" />
                  )}
                  <h3 className="text-base font-semibold text-white">
                    {isPrivileged ? t("hostControls") : t("unlockHostTitle")}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-white"
                  aria-label={t("close")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5">
                {!isPrivileged ? (
                  <form onSubmit={handleUnlock} className="space-y-4">
                    <p className="text-sm text-white/65">{t("unlockHostSubtitle")}</p>
                    <input
                      type="password"
                      inputMode="numeric"
                      autoFocus
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder={t("pinPlaceholder")}
                      className="tabular-nums w-full rounded-2xl border border-white/15 bg-white/[0.07] px-4 py-3 text-center text-xl tracking-[0.35em] text-white placeholder:tracking-normal placeholder:text-white/35 outline-none focus:border-white/45"
                    />
                    {pinError && (
                      <p className="rounded-2xl border border-red-400/25 bg-red-500/15 px-3.5 py-2 text-xs text-red-200">
                        {pinError}
                      </p>
                    )}
                    <GlassButton
                      type="submit"
                      variant="primary"
                      size="lg"
                      disabled={verifying || pin.trim().length < 4}
                      className="w-full"
                    >
                      {verifying && <Loader2 className="h-4 w-4 animate-spin" />}
                      <span>{t("unlockButton")}</span>
                    </GlassButton>
                  </form>
                ) : (
                  <div className="space-y-6">
                    {/* Active Speaker Picker */}
                    <section>
                      <div className="mb-2.5 flex items-center justify-between">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-white/55">
                          {t("speakersSection")}
                        </h4>
                        <button
                          type="button"
                          onClick={() => void loadDevices()}
                          className="inline-flex items-center gap-1 text-xs text-white/60 hover:text-white"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${loadingDevices ? "animate-spin" : ""}`}
                          />
                          <span>{t("refreshDevices")}</span>
                        </button>
                      </div>
                      {devices.length === 0 ? (
                        <p className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 text-xs text-white/55">
                          {t("noDevicesFound")}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {devices.map((dev) => {
                            const selected = dev.id === activeDeviceId || dev.isActive;
                            return (
                              <button
                                key={dev.id}
                                type="button"
                                onClick={() => handleSelectSpeaker(dev.id, dev.name)}
                                className={`flex w-full items-center justify-between rounded-2xl border px-3.5 py-2.5 text-left text-sm transition ${
                                  selected
                                    ? "border-emerald-400/40 bg-emerald-500/15 text-white"
                                    : "border-white/10 bg-white/[0.04] text-white/80 hover:bg-white/[0.09]"
                                }`}
                              >
                                <span className="flex items-center gap-2.5">
                                  <Speaker className="h-4 w-4 text-emerald-300" />
                                  <span className="font-medium">{dev.name}</span>
                                </span>
                                {selected && <Check className="h-4 w-4 text-emerald-300" />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    {/* Room Permissions */}
                    <section>
                      <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-white/55">
                        {t("permissionsSection")}
                      </h4>
                      <div className="divide-y divide-white/[0.08] rounded-2xl border border-white/10 bg-white/[0.04] px-4 py-1">
                        <ToggleRow
                          label={t("permAllowQueue")}
                          checked={permissions.allowGuestQueue}
                          onChange={(v) => void onUpdatePermissions({ allowGuestQueue: v })}
                        />
                        <ToggleRow
                          label={t("permRequireApproval")}
                          checked={permissions.requireApproval}
                          onChange={(v) => void onUpdatePermissions({ requireApproval: v })}
                        />
                        <ToggleRow
                          label={t("permBlockExplicit")}
                          checked={permissions.blockExplicit}
                          onChange={(v) => void onUpdatePermissions({ blockExplicit: v })}
                        />
                        <ToggleRow
                          label={t("permAllowReorder")}
                          checked={permissions.allowGuestReorder}
                          onChange={(v) => void onUpdatePermissions({ allowGuestReorder: v })}
                        />
                        <ToggleRow
                          label={t("permAllowDeleteOwn")}
                          checked={permissions.allowGuestDeleteOwn}
                          onChange={(v) => void onUpdatePermissions({ allowGuestDeleteOwn: v })}
                        />
                        <ToggleRow
                          label={t("permAllowDuplicates")}
                          checked={permissions.allowDuplicateTracks}
                          onChange={(v) => void onUpdatePermissions({ allowDuplicateTracks: v })}
                        />
                        <ToggleRow
                          label={t("permAllowVolume")}
                          checked={permissions.allowGuestVolume}
                          onChange={(v) => void onUpdatePermissions({ allowGuestVolume: v })}
                        />

                        <div className="py-3">
                          <span className="mb-2 block text-sm text-white/85">
                            {t("permSkipMode")}
                          </span>
                          <div className="grid grid-cols-3 gap-1 rounded-full border border-white/10 bg-black/30 p-1 text-xs">
                            {(["vote", "anyone", "none"] as SkipMode[]).map((mode) => (
                              <button
                                key={mode}
                                type="button"
                                onClick={() =>
                                  void onUpdatePermissions({ allowGuestSkip: mode })
                                }
                                className={`rounded-full py-1.5 font-medium transition ${
                                  permissions.allowGuestSkip === mode
                                    ? "bg-white text-neutral-950"
                                    : "text-white/65 hover:text-white"
                                }`}
                              >
                                {mode === "vote"
                                  ? t("skipModeVote")
                                  : mode === "anyone"
                                    ? t("skipModeAnyone")
                                    : t("skipModeNone")}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex items-center justify-between py-3">
                          <span className="text-sm text-white/85">
                            {t("permMaxTracks")}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                void onUpdatePermissions({
                                  maxQueuedPerGuest: Math.max(
                                    1,
                                    permissions.maxQueuedPerGuest - 1
                                  ),
                                })
                              }
                              className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                              aria-label="Decrease max tracks"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="tabular-nums w-6 text-center text-sm font-semibold">
                              {permissions.maxQueuedPerGuest}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                void onUpdatePermissions({
                                  maxQueuedPerGuest: Math.min(
                                    50,
                                    permissions.maxQueuedPerGuest + 1
                                  ),
                                })
                              }
                              className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                              aria-label="Increase max tracks"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="py-3">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <span className="block text-sm text-white/85">
                                {t("permGlobalLyricsDelay")}
                              </span>
                              <span className="block text-[11px] text-white/45">
                                {t("permGlobalLyricsDelayHint")}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  void onUpdatePermissions({
                                    globalLyricsOffsetMs: Math.max(
                                      -5000,
                                      (permissions.globalLyricsOffsetMs ?? 0) - 100
                                    ),
                                  })
                                }
                                className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                                aria-label="Decrease global lyrics delay"
                              >
                                <Minus className="h-3.5 w-3.5" />
                              </button>
                              <span className="tabular-nums w-12 text-center text-xs font-semibold text-white">
                                {`${(permissions.globalLyricsOffsetMs ?? 0) > 0 ? "+" : ""}${(
                                  (permissions.globalLyricsOffsetMs ?? 0) / 1000
                                ).toFixed(1)}s`}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  void onUpdatePermissions({
                                    globalLyricsOffsetMs: Math.min(
                                      5000,
                                      (permissions.globalLyricsOffsetMs ?? 0) + 100
                                    ),
                                  })
                                }
                                className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                                aria-label="Increase global lyrics delay"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                              {(permissions.globalLyricsOffsetMs ?? 0) !== 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void onUpdatePermissions({ globalLyricsOffsetMs: 0 })
                                  }
                                  className="ml-0.5 rounded-full bg-white/10 px-2 py-1 text-[10px] font-medium text-white/75 hover:bg-white/20 hover:text-white"
                                >
                                  {t("globalLyricsDelayReset")}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Members */}
                    <section>
                      <h4 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-white/55">
                        {t("membersSection")} ({memberList.length})
                      </h4>
                      <div className="space-y-2">
                        {memberList.map((m) => {
                          const canModerate =
                            m.role !== "host" && (role === "host" || m.role === "guest");
                          const pendingConfirm =
                            confirmAction?.memberId === m.memberId ? confirmAction.type : null;

                          const isRemovalConfirm =
                            pendingConfirm === "kick" || pendingConfirm === "ban";
                          return (
                            <div
                              key={m.memberId}
                              className="rounded-2xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <span
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white"
                                    style={{ backgroundColor: m.avatarColor }}
                                  >
                                    {m.displayName.slice(0, 1).toUpperCase()}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <p className="truncate text-sm font-medium text-white">
                                        {m.displayName}
                                      </p>
                                      {m.isMuted && (
                                        <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                                          {t("mutedBadge")}
                                        </span>
                                      )}
                                    </div>
                                    <p className="text-[11px] text-white/50">
                                      {m.role === "host"
                                        ? t("roleHost")
                                        : m.role === "cohost"
                                          ? t("roleCohost")
                                          : t("roleGuest")}
                                    </p>
                                  </div>
                                </div>

                                {canModerate && (
                                  <div className="flex shrink-0 items-center gap-1">
                                    {pendingConfirm === "transfer" ? (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setConfirmAction(null);
                                            void onTransferHost(m.memberId);
                                          }}
                                          className="rounded-full bg-amber-400 px-2.5 py-1 text-[11px] font-semibold text-neutral-950 transition hover:bg-amber-300"
                                        >
                                          {t("confirmTransferHost")}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmAction(null)}
                                          className="rounded-full px-2 py-1 text-[11px] text-white/65 hover:bg-white/10 hover:text-white"
                                        >
                                          {t("cancel")}
                                        </button>
                                      </>
                                    ) : isRemovalConfirm ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setConfirmAction(null);
                                          setModerationReason("");
                                          setBanIpChecked(false);
                                        }}
                                        className="rounded-full px-2 py-1 text-[11px] text-white/65 hover:bg-white/10 hover:text-white"
                                      >
                                        {t("cancel")}
                                      </button>
                                    ) : (
                                      <>
                                        {role === "host" && (
                                          <>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setModerationReason("");
                                                setBanIpChecked(false);
                                                setConfirmAction({
                                                  memberId: m.memberId,
                                                  type: "transfer",
                                                });
                                              }}
                                              className="rounded-full p-1.5 text-white/60 hover:bg-amber-500/20 hover:text-amber-300"
                                              title={t("transferHost")}
                                              aria-label={t("transferHost")}
                                            >
                                              <Crown className="h-4 w-4" />
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                void onManageMember(
                                                  m.memberId,
                                                  m.role === "cohost" ? "demote" : "promote"
                                                )
                                              }
                                              className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-amber-300"
                                              title={m.role === "cohost" ? t("demote") : t("promote")}
                                              aria-label={m.role === "cohost" ? t("demote") : t("promote")}
                                            >
                                              <Shield className="h-4 w-4" />
                                            </button>
                                          </>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void onManageMember(
                                              m.memberId,
                                              m.isMuted ? "unmute" : "mute"
                                            )
                                          }
                                          className={`rounded-full p-1.5 transition ${
                                            m.isMuted
                                              ? "bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                                              : "text-white/60 hover:bg-white/10 hover:text-amber-200"
                                          }`}
                                          title={m.isMuted ? t("unmute") : t("mute")}
                                          aria-label={m.isMuted ? t("unmute") : t("mute")}
                                        >
                                          {m.isMuted ? (
                                            <Volume2 className="h-4 w-4" />
                                          ) : (
                                            <VolumeX className="h-4 w-4" />
                                          )}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setModerationReason("");
                                            setBanIpChecked(false);
                                            setConfirmAction({
                                              memberId: m.memberId,
                                              type: "kick",
                                            });
                                          }}
                                          className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-white"
                                          title={t("kick")}
                                          aria-label={t("kick")}
                                        >
                                          <UserMinus className="h-4 w-4" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setModerationReason("");
                                            setBanIpChecked(false);
                                            setConfirmAction({
                                              memberId: m.memberId,
                                              type: "ban",
                                            });
                                          }}
                                          className="rounded-full p-1.5 text-white/60 hover:bg-red-500/20 hover:text-red-300"
                                          title={t("permaban")}
                                          aria-label={t("permaban")}
                                        >
                                          <Ban className="h-4 w-4" />
                                        </button>
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>

                              {canModerate && isRemovalConfirm && (
                                <div className="mt-2.5 space-y-2 border-t border-white/10 pt-2.5">
                                  <input
                                    type="text"
                                    value={moderationReason}
                                    onChange={(e) => setModerationReason(e.target.value)}
                                    maxLength={200}
                                    placeholder={t("moderationReasonPlaceholder")}
                                    className="w-full rounded-xl border border-white/15 bg-black/35 px-3 py-2 text-xs text-white placeholder:text-white/40 focus:border-white/35 focus:outline-none"
                                  />
                                  {pendingConfirm === "ban" && (
                                    <label className="flex cursor-pointer items-start gap-2 text-[11px] leading-snug text-white/75">
                                      <input
                                        type="checkbox"
                                        checked={banIpChecked}
                                        onChange={(e) => setBanIpChecked(e.target.checked)}
                                        className="mt-0.5 h-3.5 w-3.5 rounded border-white/30 bg-black/40 accent-red-500"
                                      />
                                      <span>{t("alsoBanIpLabel")}</span>
                                    </label>
                                  )}
                                  <div className="flex items-center justify-end gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const reason = moderationReason.trim();
                                        const banIp = pendingConfirm === "ban" ? banIpChecked : false;
                                        setConfirmAction(null);
                                        setModerationReason("");
                                        setBanIpChecked(false);
                                        void onManageMember(m.memberId, pendingConfirm, {
                                          reason,
                                          banIp,
                                        });
                                      }}
                                      className="rounded-full bg-red-500 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-red-400"
                                    >
                                      {pendingConfirm === "kick"
                                        ? t("confirmKick")
                                        : t("confirmPermaban")}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>

                    {/* Permabanned Users (Host & Co-host) */}
                    <section>
                      <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-white/55">
                        {t("bannedUsersSection")} ({bans.length})
                      </h4>
                      {bans.length === 0 ? (
                        <p className="rounded-2xl border border-white/10 bg-white/[0.03] px-3.5 py-3 text-xs text-white/50">
                          {t("noBannedUsers")}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {bans.map((b) => (
                            <div
                              key={b.banId}
                              className="flex items-center justify-between gap-2.5 rounded-2xl border border-red-400/20 bg-red-500/[0.06] px-3 py-2.5"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p className="truncate text-sm font-medium text-white">
                                    {b.displayName}
                                  </p>
                                  {b.banIp && (
                                    <span className="rounded-full bg-red-500/25 px-1.5 py-0.5 text-[10px] font-medium text-red-200">
                                      {t("banIpBadge")}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-0.5 break-words text-xs text-white/75">
                                  {b.reason ? b.reason : t("noReasonProvided")}
                                </p>
                                <p className="mt-0.5 text-[10px] text-white/45">
                                  {t("bannedByLabel")} {b.bannedBy}
                                </p>
                              </div>
                              <button
                                type="button"
                                disabled={deletingBanId === b.banId}
                                onClick={async () => {
                                  setDeletingBanId(b.banId);
                                  try {
                                    await onDeleteBan(b.banId);
                                  } finally {
                                    setDeletingBanId((prev) => (prev === b.banId ? null : prev));
                                  }
                                }}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/15 bg-white/[0.08] px-2.5 py-1.5 text-[11px] font-medium text-white/85 transition hover:bg-white/[0.18] hover:text-white disabled:opacity-50"
                                title={t("unbanUser")}
                                aria-label={t("unbanUser")}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>{t("unbanUser")}</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Seamless Cross-Machine Server Handoff (Host Only) */}
                    {role === "host" && (
                      <section>
                        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-white/55">
                          {t("handoffSection")}
                        </h4>
                        <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
                          <p className="text-xs text-white/65">{t("handoffSubtitle")}</p>
                          {!handoff ? (
                            <GlassButton
                              type="button"
                              variant="glass"
                              size="sm"
                              disabled={handoffLoading}
                              onClick={() => void handleGenerateHandoff()}
                              className="mt-3 w-full"
                            >
                              <ArrowRightLeft className="h-3.5 w-3.5" />
                              <span>
                                {handoffLoading ? t("handoffGenerating") : t("handoffGenerate")}
                              </span>
                            </GlassButton>
                          ) : (
                            <div className="mt-3 space-y-2.5">
                              <div className="overflow-x-auto rounded-xl border border-white/10 bg-black/40 p-2.5 font-mono text-[11px] text-emerald-200">
                                <code>{handoff.cliCommand}</code>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] text-white/45">
                                  {t("handoffExpiresHint")}
                                </span>
                                <GlassButton
                                  type="button"
                                  variant="primary"
                                  size="sm"
                                  onClick={() => void handleCopyCommand()}
                                >
                                  {copiedCmd ? (
                                    <Check className="h-3.5 w-3.5" />
                                  ) : (
                                    <Copy className="h-3.5 w-3.5" />
                                  )}
                                  <span>
                                    {copiedCmd ? t("handoffCopied") : t("handoffCopy")}
                                  </span>
                                </GlassButton>
                              </div>
                            </div>
                          )}
                        </div>
                      </section>
                    )}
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

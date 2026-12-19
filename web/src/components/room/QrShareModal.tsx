import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Copy, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useT } from "../../i18n";
import { formatRoomCode } from "../../lib/hostClient";
import { GlassButton, GlassCard } from "../glass/GlassCard";

interface QrShareModalProps {
  open: boolean;
  onClose: () => void;
  roomCode: string | null;
  roomName: string;
}

export function QrShareModal({ open, onClose, roomCode, roomName }: QrShareModalProps) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const shareUrl = roomCode
    ? `${window.location.origin}/#c=${roomCode}`
    : window.location.href;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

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
            <GlassCard variant="elevated" className="p-6 text-center">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-white">{roomName}</span>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-white"
                  aria-label={t("close")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <p className="mt-1 text-left text-xs text-white/60">{t("shareSubtitle")}</p>

              <div className="mx-auto my-6 inline-flex rounded-3xl bg-white p-4 shadow-glass">
                <QRCodeSVG value={shareUrl} size={196} level="M" />
              </div>

              {roomCode && (
                <div className="mb-5">
                  <p className="text-[11px] font-medium uppercase tracking-widest text-white/50">
                    {t("roomCodeLabel")}
                  </p>
                  <p className="tabular-nums mt-1 text-3xl font-bold tracking-[0.2em] text-white">
                    {formatRoomCode(roomCode)}
                  </p>
                </div>
              )}

              <GlassButton variant="primary" size="lg" onClick={() => void handleCopy()} className="w-full">
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                <span>{copied ? t("linkCopied") : t("copyLink")}</span>
              </GlassButton>
            </GlassCard>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

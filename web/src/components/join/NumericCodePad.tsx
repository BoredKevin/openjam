import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Disc3, Globe, Terminal, X } from "lucide-react";
import { useT } from "../../i18n";
import { GlassButton, GlassCard } from "../glass/GlassCard";

interface NumericCodePadProps {
  initialCode?: string;
  loading: boolean;
  error: string | null;
  onJoin: (code: string, displayName: string) => void;
}

function extractRoomCode(raw: string): string {
  const hashMatch = raw.match(/#c=(\d{6})/);
  if (hashMatch) return hashMatch[1];
  return raw.replace(/\D/g, "").slice(0, 6);
}

export function NumericCodePad({
  initialCode = "",
  loading,
  error,
  onJoin,
}: NumericCodePadProps) {
  const { t, locale, setLocale } = useT();
  const [digits, setDigits] = useState<string[]>(() => {
    const clean = initialCode.replace(/\D/g, "").slice(0, 6);
    return Array.from({ length: 6 }, (_, i) => clean[i] ?? "");
  });
  const [displayName, setDisplayName] = useState<string>(() => {
    try {
      return localStorage.getItem("openjam_display_name") || "";
    } catch {
      return "";
    }
  });
  const [showHostGuide, setShowHostGuide] = useState(false);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    const clean = initialCode.replace(/\D/g, "").slice(0, 6);
    if (clean.length === 6) {
      setDigits(clean.split(""));
    } else {
      inputRefs.current[0]?.focus();
    }
  }, [initialCode]);

  useEffect(() => {
    if (!showHostGuide) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowHostGuide(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showHostGuide]);

  const codeValue = digits.join("");

  const handleDigitChange = (index: number, raw: string) => {
    const cleaned = extractRoomCode(raw);
    if (!cleaned) {
      const next = [...digits];
      next[index] = "";
      setDigits(next);
      return;
    }

    if (cleaned.length > 1) {
      const next = [...digits];
      const start = cleaned.length === 6 ? 0 : index;
      for (let i = 0; i < cleaned.length && start + i < 6; i++) {
        next[start + i] = cleaned[i];
      }
      setDigits(next);
      const targetIdx = Math.min(5, start + cleaned.length);
      inputRefs.current[targetIdx]?.focus();
      return;
    }

    const next = [...digits];
    next[index] = cleaned;
    setDigits(next);
    if (index < 5) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handlePaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    const cleaned = extractRoomCode(pasted);
    if (cleaned.length > 1) {
      e.preventDefault();
      handleDigitChange(index, cleaned);
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !digits[index] && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowLeft" && index > 0) {
      e.preventDefault();
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowRight" && index < 5) {
      e.preventDefault();
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = displayName.trim() || t("unknownGuest");
    try {
      localStorage.setItem("openjam_display_name", trimmedName);
    } catch {
      // ignore
    }
    onJoin(codeValue, trimmedName);
  };

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <div className="fixed right-4 top-4 z-20">
        <GlassButton
          size="sm"
          variant="glass"
          onClick={() => setLocale(locale === "en" ? "id" : "en")}
          aria-label="Toggle language"
        >
          <Globe className="h-3.5 w-3.5" />
          <span className="uppercase">{locale}</span>
        </GlassButton>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 18, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 280, damping: 28 }}
        className="w-full max-w-md"
      >
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/20 bg-white/10 shadow-glass-sm">
            <Disc3 className="h-7 w-7 text-white" />
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-white">{t("appName")}</h1>
          <p className="mt-1.5 text-sm text-white/65">{t("tagline")}</p>
        </div>

        <GlassCard className="p-6 sm:p-7">
          <h2 className="text-lg font-semibold text-white">{t("joinTitle")}</h2>
          <p className="mt-1 text-sm text-white/60">{t("joinSubtitle")}</p>

          <form onSubmit={handleSubmit} className="mt-6 space-y-5">
            <div>
              <label className="mb-2 block text-xs font-medium uppercase tracking-wider text-white/55">
                {t("roomCodeLabel")}
              </label>
              <div className="flex items-center justify-between gap-2">
                {digits.map((digit, idx) => (
                  <React.Fragment key={idx}>
                    {idx === 3 && (
                      <span className="select-none text-lg font-medium text-white/30">–</span>
                    )}
                    <input
                      ref={(el) => {
                        inputRefs.current[idx] = el;
                      }}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={digit}
                      onChange={(e) => handleDigitChange(idx, e.target.value)}
                      onPaste={(e) => handlePaste(idx, e)}
                      onKeyDown={(e) => handleKeyDown(idx, e)}
                      aria-label={`${t("roomCodeLabel")} ${idx + 1}`}
                      className="tabular-nums h-14 w-full rounded-2xl border border-white/15 bg-white/[0.07] text-center text-2xl font-semibold text-white outline-none transition-all focus:border-white/45 focus:bg-white/[0.13] focus:ring-2 focus:ring-white/20"
                    />
                  </React.Fragment>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor="openjam-display-name"
                className="mb-2 block text-xs font-medium uppercase tracking-wider text-white/55"
              >
                {t("displayNameLabel")}
              </label>
              <input
                id="openjam-display-name"
                type="text"
                maxLength={40}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t("displayNamePlaceholder")}
                className="w-full rounded-2xl border border-white/15 bg-white/[0.07] px-4 py-3 text-sm text-white placeholder:text-white/35 outline-none transition-all focus:border-white/45 focus:bg-white/[0.12]"
              />
            </div>

            {error && (
              <p className="rounded-2xl border border-red-400/25 bg-red-500/15 px-3.5 py-2.5 text-xs text-red-200">
                {error}
              </p>
            )}

            <GlassButton
              type="submit"
              variant="primary"
              size="lg"
              disabled={loading || codeValue.length !== 6}
              className="w-full"
            >
              {loading ? t("joiningButton") : t("joinButton")}
            </GlassButton>
          </form>
        </GlassCard>

        <div className="mt-6 text-center">
          <button
            type="button"
            onClick={() => setShowHostGuide(true)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-white/55 transition-colors hover:text-white"
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>{t("hostYourOwn")}</span>
          </button>
        </div>
      </motion.div>

      <AnimatePresence>
        {showHostGuide && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
            onClick={() => setShowHostGuide(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ type: "spring", stiffness: 320, damping: 28 }}
              className="w-full max-w-md"
              onClick={(e) => e.stopPropagation()}
            >
              <GlassCard variant="elevated" className="p-6">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-lg font-semibold text-white">
                      {t("hostGuideTitle")}
                    </h3>
                    <p className="mt-1 text-sm text-white/65">
                      {t("hostGuideSubtitle")}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowHostGuide(false)}
                    className="rounded-full p-1.5 text-white/60 hover:bg-white/10 hover:text-white"
                    aria-label={t("close")}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="mt-5 space-y-4 text-sm text-white/80">
                  <div>
                    <p className="mb-2 text-xs font-medium text-white/55">
                      {t("hostGuideStep1")}
                    </p>
                    <pre className="overflow-x-auto rounded-2xl border border-white/10 bg-black/45 px-4 py-3 font-mono text-xs text-emerald-300">
                      {`pip install openjam\nopenjam start`}
                    </pre>
                  </div>
                  <p className="text-xs text-white/65">{t("hostGuideStep2")}</p>
                </div>

                <div className="mt-6 flex justify-end">
                  <GlassButton
                    variant="glass"
                    size="sm"
                    onClick={() => setShowHostGuide(false)}
                  >
                    {t("close")}
                  </GlassButton>
                </div>
              </GlassCard>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

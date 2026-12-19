import React from "react";

interface GlassCardProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  variant?: "panel" | "subtle" | "elevated";
}

export function GlassCard({
  children,
  className = "",
  variant = "panel",
  ...rest
}: GlassCardProps) {
  const styles = {
    panel:
      "bg-white/[0.08] backdrop-blur-xl backdrop-saturate-150 border border-white/[0.16] shadow-glass",
    subtle:
      "bg-white/[0.05] backdrop-blur-lg backdrop-saturate-125 border border-white/[0.11] shadow-glass-sm",
    elevated:
      "bg-neutral-900/85 backdrop-blur-xl backdrop-saturate-150 border border-white/[0.18] shadow-glass",
  }[variant];

  return (
    <div className={`rounded-3xl ${styles} ${className}`} {...rest}>
      {children}
    </div>
  );
}

interface GlassButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "glass" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
}

export function GlassButton({
  children,
  className = "",
  variant = "glass",
  size = "md",
  ...rest
}: GlassButtonProps) {
  const variantStyles = {
    primary:
      "bg-white text-neutral-950 hover:bg-white/90 active:scale-[0.98] font-semibold shadow-glass-sm",
    glass:
      "bg-white/[0.11] hover:bg-white/[0.18] active:scale-[0.98] text-white border border-white/[0.16]",
    ghost:
      "bg-transparent hover:bg-white/[0.09] active:scale-[0.98] text-white/80 hover:text-white",
    danger:
      "bg-red-500/20 hover:bg-red-500/30 active:scale-[0.98] text-red-200 border border-red-400/25",
  }[variant];

  const sizeStyles = {
    sm: "px-3 py-1.5 text-xs rounded-full",
    md: "px-4 py-2.5 text-sm rounded-2xl",
    lg: "px-5 py-3.5 text-base rounded-2xl",
  }[size];

  return (
    <button
      className={`inline-flex items-center justify-center gap-2 transition-colors transition-transform duration-150 disabled:opacity-45 disabled:pointer-events-none ${variantStyles} ${sizeStyles} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

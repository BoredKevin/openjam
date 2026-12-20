import { memo, useEffect, useRef, useState } from "react";

interface MarqueeTextProps {
  text: string;
  className?: string;
}

/**
 * Apple Music-style marquee text: stays stationary when it fits, and smoothly
 * scrolls horizontally with soft edge fades when the text overflows its container.
 */
export const MarqueeText = memo(function MarqueeText({
  text,
  className = "",
}: MarqueeTextProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [overflowPx, setOverflowPx] = useState(0);

  useEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure) return;

    const update = () => {
      const diff = measure.scrollWidth - container.clientWidth;
      setOverflowPx(diff > 4 ? Math.ceil(diff) : 0);
    };

    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(container);
      ro.observe(measure);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [text]);

  const isScrolling = overflowPx > 0;
  // Gentle Apple Music pace (~15px/s) + comfortable initial readable pause
  const durationSec = isScrolling ? Math.max(12, Math.min(32, (overflowPx + 64) / 15 + 4)) : 0;

  return (
    <div
      ref={containerRef}
      className={`relative w-full overflow-hidden whitespace-nowrap ${
        isScrolling ? "apple-marquee-mask" : ""
      } ${className}`}
    >
      {/* Hidden single-copy width probe */}
      <span
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap"
      >
        {text}
      </span>

      {isScrolling ? (
        <div
          className="apple-marquee-track inline-flex items-center whitespace-nowrap"
          style={
            {
              "--marquee-duration": `${durationSec.toFixed(2)}s`,
            } as React.CSSProperties
          }
        >
          <span className="pr-16">{text}</span>
          <span aria-hidden="true" className="pr-16">
            {text}
          </span>
        </div>
      ) : (
        <span className="block whitespace-nowrap">{text}</span>
      )}
    </div>
  );
});

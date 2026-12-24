import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./index.css";

// Reveal scrollbars only while a scrollable container is actively being scrolled.
// Lyrics containers (.lyrics-scroll-auto) manage their own state to ignore programmatic autoscroll.
const scrollTimers = new WeakMap<Element, number>();
document.addEventListener(
  "scroll",
  (event) => {
    const target = event.target;
    if (!(target instanceof Element) || target.classList.contains("lyrics-scroll-auto")) {
      return;
    }
    target.classList.add("is-scrolling");
    const existing = scrollTimers.get(target);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      target.classList.remove("is-scrolling");
      scrollTimers.delete(target);
    }, 600);
    scrollTimers.set(target, timer);
  },
  { capture: true, passive: true }
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </React.StrictMode>
);

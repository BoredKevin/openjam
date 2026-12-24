import type { NowPlaying } from "../types/openjam";

export interface ClockSyncState {
  /** Estimated (serverTimeMs - localDateNowMs) in milliseconds. */
  offsetMs: number;
  bestRttMs: number;
  samples: number;
}

export interface TimestampSample {
  trackUri: string;
  positionMs: number;
  localMs: number;
}

export interface StabilityGateState {
  awaitingStable: boolean;
  lastSample: TimestampSample | null;
}

export type StabilityDecision =
  | { status: "unfreeze" }
  | { status: "hold"; recheckDelayMs: number }
  | { status: "noop" };

export const LYRICS_OFFSET_STORAGE_KEY = "openjam_lyrics_offset_ms";
export const LYRICS_OFFSET_MIN_MS = -5000;
export const LYRICS_OFFSET_MAX_MS = 5000;
export const LYRICS_OFFSET_STEP_MS = 100;

export const STABILITY_MIN_DELTA_MS = 150;
export const STABILITY_MAX_ERROR_MS = 450;

export function projectLivePositionMs(np: NowPlaying, nowLocalMs: number): number {
  let pos = Math.max(0, np.positionMs);
  if (np.isPlaying) {
    const anchorMs = np.syncedAtLocalMs ?? np.updatedAt;
    pos += Math.max(0, nowLocalMs - anchorMs);
  }
  return np.durationMs > 0 ? Math.min(np.durationMs, pos) : pos;
}

export function sameSkipVotes(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function updateClockOffsetSample(
  prev: ClockSyncState | null,
  serverTimeMs: number,
  midpointLocalMs: number,
  rttMs: number
): ClockSyncState | null {
  if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) return prev;
  const sampleOffset = serverTimeMs - midpointLocalMs;
  if (!prev) {
    return {
      offsetMs: sampleOffset,
      bestRttMs: Math.max(10, rttMs),
      samples: 1,
    };
  }
  // Accept immediately on large clock jump, otherwise ignore high-jitter spikes.
  if (Math.abs(sampleOffset - prev.offsetMs) > 500) {
    return {
      offsetMs: sampleOffset,
      bestRttMs: Math.max(10, rttMs),
      samples: prev.samples + 1,
    };
  }
  if (rttMs > prev.bestRttMs * 2.2 && prev.samples >= 2) {
    return prev;
  }
  const alpha = rttMs <= prev.bestRttMs ? 0.5 : 0.25;
  return {
    offsetMs: prev.offsetMs + (sampleOffset - prev.offsetMs) * alpha,
    bestRttMs: Math.max(10, Math.min(prev.bestRttMs * 1.05, rttMs)),
    samples: prev.samples + 1,
  };
}

export function anchorNowPlayingState(
  np: NowPlaying,
  clockSync: ClockSyncState | null,
  serverTimeMs?: number,
  midpointLocalMs?: number
): NowPlaying {
  const serverRef = serverTimeMs ?? np.serverTimeMs ?? np.updatedAt;
  let syncedAtLocalMs: number;
  if (midpointLocalMs !== undefined) {
    syncedAtLocalMs = midpointLocalMs - (serverRef - np.updatedAt);
  } else if (clockSync) {
    syncedAtLocalMs = np.updatedAt - clockSync.offsetMs;
  } else {
    const ageMs = Math.max(0, serverRef - np.updatedAt);
    syncedAtLocalMs = Date.now() - ageMs;
  }
  return { ...np, syncedAtLocalMs };
}

/**
 * Verifies whether two consecutive server timestamps agree on playback progression
 * before unfreezing local lyric and scrubber motion.
 */
export function evaluateTimestampStability(
  gate: StabilityGateState,
  anchored: NowPlaying
): StabilityDecision {
  const sampleLocalMs = anchored.syncedAtLocalMs ?? Date.now();
  if (!anchored.isPlaying || !anchored.trackUri) {
    gate.awaitingStable = false;
    gate.lastSample = null;
    return { status: "unfreeze" };
  }

  const currentSample: TimestampSample = {
    trackUri: anchored.trackUri,
    positionMs: anchored.positionMs,
    localMs: sampleLocalMs,
  };

  if (!gate.awaitingStable) {
    gate.lastSample = currentSample;
    return { status: "noop" };
  }

  const prev = gate.lastSample;
  if (!prev || prev.trackUri !== currentSample.trackUri) {
    gate.lastSample = currentSample;
    return { status: "hold", recheckDelayMs: 550 };
  }

  const dtLocal = currentSample.localMs - prev.localMs;
  if (dtLocal < STABILITY_MIN_DELTA_MS) {
    return { status: "hold", recheckDelayMs: 500 };
  }

  const dtPos = currentSample.positionMs - prev.positionMs;
  if (Math.abs(dtPos - dtLocal) <= STABILITY_MAX_ERROR_MS) {
    gate.awaitingStable = false;
    gate.lastSample = currentSample;
    return { status: "unfreeze" };
  }

  gate.lastSample = currentSample;
  return { status: "hold", recheckDelayMs: 650 };
}

export function loadSavedLyricsOffsetMs(): number {
  try {
    const raw = localStorage.getItem(LYRICS_OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const num = Number(raw);
    if (!Number.isFinite(num)) return 0;
    return Math.max(LYRICS_OFFSET_MIN_MS, Math.min(LYRICS_OFFSET_MAX_MS, Math.round(num)));
  } catch {
    return 0;
  }
}

export function saveLyricsOffsetMs(ms: number): void {
  try {
    localStorage.setItem(LYRICS_OFFSET_STORAGE_KEY, String(ms));
  } catch {
    // ignore storage quota errors
  }
}

export type Role = "host" | "cohost" | "guest";
export type SkipMode = "vote" | "none" | "anyone";
export type QueueStatus = "pending_approval" | "queued" | "locked" | "dispatched";

export interface Permissions {
  allowGuestQueue: boolean;
  requireApproval: boolean;
  allowGuestSkip: SkipMode;
  voteSkipRatio: number;
  allowGuestReorder: boolean;
  allowGuestDeleteOwn: boolean;
  allowGuestVolume: boolean;
  blockExplicit: boolean;
  allowDuplicateTracks: boolean;
  maxQueuedPerGuest: number;
  globalLyricsOffsetMs?: number;
}

export interface BanRecord {
  banId: string;
  displayName: string;
  reason: string;
  bannedBy: string;
  bannedAt: number;
  banIp: boolean;
}

export interface MemberRemovedPayload {
  action: "kick" | "ban";
  reason: string;
  roomName?: string;
}

export interface Member {
  memberId: string;
  displayName: string;
  avatarColor: string;
  role: Role;
  isBanned: boolean;
  isMuted?: boolean;
  isOnline?: boolean;
  lastSeenAt: number;
}

export interface QueueItem {
  id: string;
  trackUri: string;
  title: string;
  artist: string;
  albumArtUrl: string;
  durationMs: number;
  isExplicit: boolean;
  addedBy: string;
  status: QueueStatus;
  skipVotes: string[];
  source?: "openjam" | "connect";
  provider?: string | null;
  addedAt?: number;
  approvedBy?: string | null;
  updatedBy?: string | null;
}

export interface AutoplayTrack {
  trackUri: string;
  title: string;
  artist: string;
  albumArtUrl: string;
  durationMs: number;
  provider?: string | null;
}

export interface QueuePayload {
  revision: number;
  items: QueueItem[];
  lockedItemId: string | null;
  autoplayPreview: AutoplayTrack[];
}

export interface HostTransferredPayload {
  newHostId: string;
  newHostName: string;
  previousHostId: string;
  previousHostRole: Role;
}

export interface HostMigratedPayload {
  tunnelUrl: string;
  roomCode: string | null;
}

export interface HandoffInitResponse {
  handoffToken: string;
  expiresAt: number;
  roomCode: string | null;
  cliCommand: string;
}

export interface NowPlaying {
  trackUri: string | null;
  title: string | null;
  artist: string | null;
  albumArtUrl: string | null;
  durationMs: number;
  positionMs: number;
  isPlaying: boolean;
  volumePercent: number;
  skipVotes: string[];
  updatedAt: number;
  serverTimeMs?: number;
  /** Client-local Date.now() timestamp corresponding to positionMs, calibrated via RTT clock sync. */
  syncedAtLocalMs?: number;
}

export interface SyncResponse {
  serverTimeMs: number;
  nowPlaying: NowPlaying;
}

export interface Device {
  id: string;
  name: string;
  type: string;
  volume: number;
  isActive: boolean;
  isControllable: boolean;
}

export interface DevicePayload {
  activeDeviceId: string | null;
  activeDeviceName: string | null;
}

export interface TrackResult {
  trackUri: string;
  title: string;
  artist: string;
  albumArtUrl: string;
  durationMs: number;
  isExplicit: boolean;
}

export type LyricsFormat = "ttml" | "lrc" | "plain";
export type LyricsSyncType = "word" | "line" | "none";
export type LyricsStatus = "idle" | "loading" | "ready" | "not_found" | "error";

export interface LyricsState {
  trackUri: string | null;
  status: LyricsStatus;
  data: string | null;
  format: LyricsFormat | null;
  syncType: LyricsSyncType;
  sourceLabel: string | null;
  sourceUrl: string | null;
  submitterName?: string | null;
  submitterUrl?: string | null;
  isrc: string | null;
  updatedAt: number;
}

export interface RoomSnapshot {
  serverTimeMs?: number;
  roomName: string;
  roomCode: string | null;
  hostMemberId?: string | null;
  activeDeviceId: string | null;
  activeDeviceName: string | null;
  nowPlaying: NowPlaying;
  lyrics?: LyricsState;
  permissions: Permissions;
  members: Record<string, Member>;
  queue: QueueItem[];
  queueRevision?: number;
  lockedItemId?: string | null;
  autoplayPreview?: AutoplayTrack[];
}

export interface StoredSession {
  code: string | null;
  tunnelUrl: string;
  memberId: string;
  displayName: string;
  role: Role;
  token: string;
}

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "offline";

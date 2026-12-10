export type Role = "host" | "cohost" | "guest";
export type SkipMode = "vote" | "none" | "anyone";
export type QueueStatus = "pending_approval" | "queued" | "dispatched";

export interface Permissions {
  allowGuestQueue: boolean;
  requireApproval: boolean;
  allowGuestSkip: SkipMode;
  voteSkipRatio: number;
  allowGuestReorder: boolean;
  allowGuestVolume: boolean;
  blockExplicit: boolean;
  maxQueuedPerGuest: number;
}

export interface Member {
  memberId: string;
  displayName: string;
  avatarColor: string;
  role: Role;
  isBanned: boolean;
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

export interface RoomSnapshot {
  roomName: string;
  roomCode: string | null;
  activeDeviceId: string | null;
  activeDeviceName: string | null;
  nowPlaying: NowPlaying;
  permissions: Permissions;
  members: Record<string, Member>;
  queue: QueueItem[];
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

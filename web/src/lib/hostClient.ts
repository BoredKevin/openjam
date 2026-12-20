import type {
  BanRecord,
  ConnectionStatus,
  Device,
  DevicePayload,
  HandoffInitResponse,
  HostMigratedPayload,
  HostTransferredPayload,
  LyricsState,
  Member,
  MemberRemovedPayload,
  NowPlaying,
  Permissions,
  QueueItem,
  QueuePayload,
  Role,
  RoomSnapshot,
  StoredSession,
  SyncResponse,
  TrackResult,
} from "../types/openjam";

const SESSION_KEY = "openjam_session_v1";
const DEVICE_ID_KEY = "openjam_device_id_v1";

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY)?.trim();
    if (existing && existing.length >= 8) return existing;
  } catch {
    // ignore storage errors
  }
  let generated = "";
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      generated = crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  if (!generated) {
    generated = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
  try {
    localStorage.setItem(DEVICE_ID_KEY, generated);
  } catch {
    // ignore
  }
  return generated;
}
const TUNNEL_URL_REGEX = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
const LOCAL_URL_REGEX = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

export class ApiError extends Error {
  status: number;
  body?: Record<string, unknown>;
  constructor(message: string, status: number, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function getBrokerBaseUrl(): string {
  const envBroker = (import.meta.env.VITE_BROKER_URL as string | undefined)?.trim();
  if (envBroker) return envBroker.replace(/\/$/, "");
  return window.location.origin;
}

export function formatRoomCode(code: string): string {
  const digits = code.replace(/\D/g, "").slice(0, 6);
  if (digits.length <= 3) return digits;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export function parseHashDeepLink(): {
  code?: string;
  tunnelUrl?: string;
} {
  const rawHash = window.location.hash.replace(/^#/, "");
  if (!rawHash) return {};
  const params = new URLSearchParams(rawHash);
  const code = params.get("c")?.replace(/\D/g, "");
  if (code && code.length === 6) {
    return { code };
  }
  const slug = params.get("h")?.trim().toLowerCase();
  if (slug && /^[a-z0-9-]+$/.test(slug)) {
    return { tunnelUrl: `https://${slug}.trycloudflare.com` };
  }
  const localPort = params.get("local")?.trim();
  if (localPort && /^\d{2,5}$/.test(localPort)) {
    return { tunnelUrl: `http://127.0.0.1:${localPort}` };
  }
  return {};
}

export async function resolveRoomCode(code: string): Promise<string> {
  const cleaned = code.replace(/\D/g, "");
  if (cleaned.length !== 6) {
    throw new ApiError("Invalid code", 400);
  }
  const broker = getBrokerBaseUrl();
  const res = await fetch(`${broker}/api/resolve/${cleaned}`, {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    let msg = "Room not found";
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new ApiError(msg, res.status);
  }
  const data = (await res.json()) as { tunnelUrl?: string };
  if (
    !data.tunnelUrl ||
    (!TUNNEL_URL_REGEX.test(data.tunnelUrl) && !LOCAL_URL_REGEX.test(data.tunnelUrl))
  ) {
    throw new ApiError("Invalid host endpoint", 502);
  }
  return data.tunnelUrl;
}

export function loadStoredSession(): StoredSession | null {
  try {
    const raw =
      localStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed?.tunnelUrl || !parsed?.token || !parsed?.memberId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: StoredSession): void {
  const serialized = JSON.stringify(session);
  try {
    localStorage.setItem(SESSION_KEY, serialized);
  } catch {
    // ignore
  }
  try {
    sessionStorage.setItem(SESSION_KEY, serialized);
  } catch {
    // ignore
  }
}

export function clearStoredSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export interface SSEHandlers {
  onSnapshot: (snapshot: RoomSnapshot) => void;
  onNowPlaying: (np: NowPlaying) => void;
  onLyricsUpdated?: (lyrics: LyricsState) => void;
  onQueueUpdated: (payload: QueuePayload) => void;
  onPermissionsUpdated: (perms: Permissions) => void;
  onMembersUpdated: (members: Record<string, Member>) => void;
  onDeviceUpdated: (device: DevicePayload) => void;
  onHostTransferred?: (payload: HostTransferredPayload) => void;
  onHostMigrated?: (payload: HostMigratedPayload) => void;
  onMemberRemoved?: (payload: MemberRemovedPayload) => void;
  onBansUpdated?: (bans: BanRecord[]) => void;
  onAuthExpired?: () => void;
  onStatusChange: (status: ConnectionStatus) => void;
}

function normalizeQueueEvent(raw: unknown): QueuePayload {
  if (Array.isArray(raw)) {
    return {
      revision: 0,
      items: raw as QueueItem[],
      lockedItemId: null,
      autoplayPreview: [],
    };
  }
  const obj = (raw || {}) as Partial<QueuePayload>;
  return {
    revision: typeof obj.revision === "number" ? obj.revision : 0,
    items: Array.isArray(obj.items) ? obj.items : [],
    lockedItemId: obj.lockedItemId ?? null,
    autoplayPreview: Array.isArray(obj.autoplayPreview) ? obj.autoplayPreview : [],
  };
}

export class HostClient {
  readonly tunnelUrl: string;
  private token: string | null;

  constructor(tunnelUrl: string, token: string | null = null) {
    this.tunnelUrl = tunnelUrl.replace(/\/$/, "");
    this.token = token;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
    authenticated = true
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers as Record<string, string> | undefined),
    };
    if (authenticated && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const res = await fetch(`${this.tunnelUrl}${path}`, {
      ...options,
      headers,
    });

    if (!res.ok) {
      let detail = `Request failed (${res.status})`;
      let parsedBody: Record<string, unknown> | undefined;
      try {
        const body = (await res.json()) as Record<string, unknown>;
        parsedBody = body;
        detail =
          (typeof body.detail === "string" && body.detail) ||
          (typeof body.error === "string" && body.error) ||
          detail;
      } catch {
        // ignore
      }
      throw new ApiError(detail, res.status, parsedBody);
    }

    return (await res.json()) as T;
  }

  async getSnapshot(): Promise<RoomSnapshot> {
    return this.request<RoomSnapshot>(
      "/api/snapshot",
      { method: "GET", cache: "no-store" },
      true
    );
  }

  async getSync(refresh = false): Promise<{
    data: SyncResponse;
    rttMs: number;
    midpointLocalMs: number;
  }> {
    const t0 = Date.now();
    const data = await this.request<SyncResponse>(
      refresh ? "/api/sync?refresh=1" : "/api/sync",
      { method: "GET", cache: "no-store" },
      true
    );
    const t1 = Date.now();
    const rttMs = Math.max(0, t1 - t0);
    return {
      data,
      rttMs,
      midpointLocalMs: t0 + rttMs / 2,
    };
  }

  async getLyrics(): Promise<LyricsState> {
    return this.request<LyricsState>(
      "/api/lyrics",
      { method: "GET", cache: "no-store" },
      true
    );
  }

  async getQueue(): Promise<QueuePayload> {
    return this.request<QueuePayload>("/api/queue", { method: "GET", cache: "no-store" }, true);
  }

  async join(displayName: string): Promise<{
    memberId: string;
    role: Role;
    avatarColor: string;
    token: string;
  }> {
    return this.request(
      "/api/join",
      { method: "POST", body: JSON.stringify({ displayName, deviceId: getOrCreateDeviceId() }) },
      false
    );
  }

  async verifyHostPin(
    pin: string,
    memberId?: string
  ): Promise<{ memberId: string; role: Role; token: string }> {
    return this.request(
      "/api/host/verify",
      { method: "POST", body: JSON.stringify({ pin, memberId }) },
      false
    );
  }

  async transferHost(
    targetMemberId: string,
    options?: { demoteSelfTo?: "cohost" | "guest"; rotatePin?: boolean }
  ): Promise<{
    ok: boolean;
    newHostId: string;
    previousHostRole: Role;
    pinRotated: boolean;
    hostPin: string | null;
    members: Record<string, Member>;
  }> {
    return this.request("/api/host/transfer", {
      method: "POST",
      body: JSON.stringify({
        targetMemberId,
        demoteSelfTo: options?.demoteSelfTo ?? "cohost",
        rotatePin: options?.rotatePin ?? false,
      }),
    });
  }

  async initHandoff(): Promise<HandoffInitResponse> {
    return this.request("/api/host/handoff/init", { method: "POST" });
  }

  async search(query: string, signal?: AbortSignal): Promise<TrackResult[]> {
    const encoded = encodeURIComponent(query);
    const data = await this.request<{ tracks: TrackResult[] }>(
      `/api/search?q=${encoded}`,
      { method: "GET", signal },
      true
    );
    return data.tracks;
  }

  async addToQueue(
    track: TrackResult
  ): Promise<{ item: QueueItem; revision: number; queue?: QueuePayload }> {
    return this.request("/api/queue", {
      method: "POST",
      body: JSON.stringify(track),
    });
  }

  async approveQueueItem(
    itemId: string
  ): Promise<{ item: QueueItem; revision: number; queue?: QueuePayload }> {
    return this.request(`/api/queue/${encodeURIComponent(itemId)}/approve`, {
      method: "POST",
    });
  }

  async updateQueueItem(
    itemId: string,
    action: "move" | "play_next" | "approve" | "reject",
    targetIndex?: number
  ): Promise<{ item?: QueueItem; ok?: boolean; revision: number; queue?: QueuePayload }> {
    return this.request(`/api/queue/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify(
        targetIndex !== undefined ? { action, targetIndex } : { action }
      ),
    });
  }

  async removeQueueItem(
    itemId: string
  ): Promise<{ ok: boolean; revision: number; queue?: QueuePayload }> {
    return this.request(`/api/queue/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
    });
  }

  async clearQueue(
    includePending = false
  ): Promise<{ ok: boolean; removed: number; revision: number; queue?: QueuePayload }> {
    return this.request(`/api/queue?includePending=${includePending ? "true" : "false"}`, {
      method: "DELETE",
    });
  }

  async reorderQueue(
    orderedIds: string[],
    expectedRevision?: number
  ): Promise<QueuePayload> {
    return this.request("/api/queue/reorder", {
      method: "PATCH",
      body: JSON.stringify(
        expectedRevision !== undefined ? { orderedIds, expectedRevision } : { orderedIds }
      ),
    });
  }

  async voteSkip(): Promise<{ skipped: boolean; votes: number; required: number }> {
    return this.request("/api/playback/vote-skip", { method: "POST" });
  }

  async playbackAction(
    action: "play" | "pause" | "next" | "prev" | "seek" | "volume",
    payload?: { positionMs?: number; volumePercent?: number }
  ): Promise<{ ok: boolean; serverTimeMs?: number; nowPlaying: NowPlaying }> {
    return this.request(`/api/playback/${action}`, {
      method: "POST",
      body: payload ? JSON.stringify(payload) : undefined,
    });
  }

  async getDevices(): Promise<{
    activeDeviceId: string | null;
    activeDeviceName: string | null;
    devices: Device[];
  }> {
    return this.request("/api/devices", { method: "GET" }, true);
  }

  async selectDevice(deviceId: string): Promise<DevicePayload> {
    return this.request(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: "POST",
    });
  }

  async updatePermissions(
    patch: Partial<Permissions>
  ): Promise<{ permissions: Permissions }> {
    return this.request("/api/permissions", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async manageMember(
    memberId: string,
    action: "promote" | "demote" | "kick" | "ban" | "mute" | "unmute",
    options?: { reason?: string; banIp?: boolean }
  ): Promise<{ ok: boolean; members: Record<string, Member>; bans?: BanRecord[] }> {
    const body =
      options && (options.reason !== undefined || options.banIp !== undefined)
        ? JSON.stringify({
            reason: options.reason ?? "",
            banIp: Boolean(options.banIp),
          })
        : undefined;
    return this.request(`/api/members/${encodeURIComponent(memberId)}/${action}`, {
      method: "POST",
      body,
    });
  }

  async getBans(): Promise<{ bans: BanRecord[] }> {
    return this.request<{ bans: BanRecord[] }>("/api/bans", { method: "GET", cache: "no-store" }, true);
  }

  async deleteBan(banId: string): Promise<{ ok: boolean; bans: BanRecord[] }> {
    return this.request<{ ok: boolean; bans: BanRecord[] }>(
      `/api/bans/${encodeURIComponent(banId)}`,
      { method: "DELETE" },
      true
    );
  }

  subscribe(handlers: SSEHandlers): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let source: EventSource | null = null;
    let retryMs = 1000;
    let retryTimer: number | null = null;
    let wsFailures = 0;

    const tokenQuery = this.token ? `?token=${encodeURIComponent(this.token)}` : "";

    const dispatchEvent = (eventName: string, data: unknown) => {
      switch (eventName) {
        case "snapshot":
          handlers.onSnapshot(data as RoomSnapshot);
          break;
        case "now_playing":
          handlers.onNowPlaying(data as NowPlaying);
          break;
        case "lyrics_updated":
          handlers.onLyricsUpdated?.(data as LyricsState);
          break;
        case "queue_updated":
          handlers.onQueueUpdated(normalizeQueueEvent(data));
          break;
        case "permissions_updated":
          handlers.onPermissionsUpdated(data as Permissions);
          break;
        case "members_updated":
          handlers.onMembersUpdated(data as Record<string, Member>);
          break;
        case "device_updated":
          handlers.onDeviceUpdated(data as DevicePayload);
          break;
        case "host_transferred":
          handlers.onHostTransferred?.(data as HostTransferredPayload);
          break;
        case "host_migrated":
          handlers.onHostMigrated?.(data as HostMigratedPayload);
          break;
        case "member_removed":
          closed = true;
          ws?.close();
          source?.close();
          handlers.onMemberRemoved?.(data as MemberRemovedPayload);
          break;
        case "bans_updated":
          if (Array.isArray(data)) {
            handlers.onBansUpdated?.(data as BanRecord[]);
          }
          break;
        default:
          break;
      }
    };

    const scheduleReconnect = (useSseFallback: boolean) => {
      if (closed) return;
      handlers.onStatusChange(retryMs >= 8000 ? "offline" : "reconnecting");
      retryTimer = window.setTimeout(() => {
        retryMs = Math.min(15000, retryMs * 1.8);
        if (useSseFallback) connectSse();
        else connectWs();
      }, retryMs);
    };

    const connectSse = () => {
      if (closed) return;
      handlers.onStatusChange(retryMs > 1000 ? "reconnecting" : "connecting");
      source = new EventSource(`${this.tunnelUrl}/api/events${tokenQuery}`);

      source.onopen = () => {
        retryMs = 1000;
        handlers.onStatusChange("connected");
      };

      const bindJson = <T,>(eventName: string, cb: (data: T) => void) => {
        source?.addEventListener(eventName, (evt: MessageEvent<string>) => {
          try {
            cb(JSON.parse(evt.data) as T);
          } catch {
            // ignore malformed event frames
          }
        });
      };

      bindJson<RoomSnapshot>("snapshot", handlers.onSnapshot);
      bindJson<NowPlaying>("now_playing", handlers.onNowPlaying);
      bindJson<LyricsState>("lyrics_updated", (d) => handlers.onLyricsUpdated?.(d));
      bindJson<unknown>("queue_updated", (raw) =>
        handlers.onQueueUpdated(normalizeQueueEvent(raw))
      );
      bindJson<Permissions>("permissions_updated", handlers.onPermissionsUpdated);
      bindJson<Record<string, Member>>("members_updated", handlers.onMembersUpdated);
      bindJson<DevicePayload>("device_updated", handlers.onDeviceUpdated);
      bindJson<HostTransferredPayload>("host_transferred", (d) =>
        handlers.onHostTransferred?.(d)
      );
      bindJson<HostMigratedPayload>("host_migrated", (d) => handlers.onHostMigrated?.(d));
      bindJson<MemberRemovedPayload>("member_removed", (d) => {
        closed = true;
        source?.close();
        handlers.onMemberRemoved?.(d);
      });
      bindJson<BanRecord[]>("bans_updated", (d) => {
        if (Array.isArray(d)) handlers.onBansUpdated?.(d);
      });

      source.onerror = () => {
        source?.close();
        source = null;
        scheduleReconnect(true);
      };
    };

    const connectWs = () => {
      if (closed) return;
      handlers.onStatusChange(retryMs > 1000 ? "reconnecting" : "connecting");
      const wsBase = this.tunnelUrl.replace(/^http/, "ws");
      let opened = false;

      try {
        ws = new WebSocket(`${wsBase}/api/ws${tokenQuery}`);
      } catch {
        connectSse();
        return;
      }

      ws.onopen = () => {
        opened = true;
        wsFailures = 0;
        retryMs = 1000;
        handlers.onStatusChange("connected");
      };

      ws.onmessage = (evt: MessageEvent<string>) => {
        try {
          const msg = JSON.parse(evt.data) as { event?: string; data?: unknown };
          if (msg.event) {
            dispatchEvent(msg.event, msg.data);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        ws?.close();
      };

      ws.onclose = (evt: CloseEvent) => {
        ws = null;
        if (closed) return;
        if (evt.code === 4401) {
          closed = true;
          handlers.onAuthExpired?.();
          return;
        }
        if (!opened) {
          wsFailures += 1;
          if (wsFailures >= 2) {
            connectSse();
            return;
          }
        }
        scheduleReconnect(false);
      };
    };

    connectWs();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      ws?.close();
      source?.close();
    };
  }
}

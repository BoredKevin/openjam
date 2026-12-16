const TUNNEL_URL_REGEX = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
const CODE_REGEX = /^\d{6}$/;
const ROOM_TTL_SEC = 7200;
const REGISTER_WINDOW_SEC = 600;
const REGISTER_MAX_PER_WINDOW = 5;
const HANDSHAKE_TIMEOUT_MS = 2000;
const MAX_CODE_ATTEMPTS = 4; // initial attempt + 3 retries

interface RoomRecord {
  tunnelUrl: string;
  revokeTokenHash: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function getClientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "127.0.0.1"
  );
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return toHex(new Uint8Array(digest));
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function generateSixDigitCode(): string {
  // Rejection sampling avoids modulo bias across 0..999999.
  const limit = 1_000_000;
  const maxUnbiased = Math.floor(0x1_0000_0000 / limit) * limit;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < maxUnbiased) {
      return String(buf[0] % limit).padStart(6, "0");
    }
  }
}

function generateRevokeToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1] : null;
}

async function checkRegisterKvQuota(env: Env, ip: string): Promise<boolean> {
  // Enforce the 10-minute (600s) window in KV since Workers Rate Limiting binding supports 10s/60s periods.
  const rlKey = `rl:reg:${ip}`;
  const raw = await env.ROOMS_KV.get(rlKey);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  if (count >= REGISTER_MAX_PER_WINDOW) {
    return false;
  }
  await env.ROOMS_KV.put(rlKey, String(count + 1), { expirationTtl: REGISTER_WINDOW_SEC });
  return true;
}

async function verifyTunnelHealth(tunnelUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${tunnelUrl}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      return false;
    }
    const data = (await res.json()) as { app?: unknown } | null;
    return Boolean(data && typeof data === "object" && data.app === "openjam");
  } catch {
    return false;
  }
}

async function verifyCodeAndToken(
  env: Env,
  code: string,
  request: Request
): Promise<{ ok: true; record: RoomRecord } | { ok: false; response: Response }> {
  if (!CODE_REGEX.test(code)) {
    return { ok: false, response: jsonResponse({ error: "Invalid room code format" }, 400) };
  }

  const token = extractBearerToken(request);
  if (!token) {
    return { ok: false, response: jsonResponse({ error: "Missing bearer token" }, 401) };
  }

  const raw = await env.ROOMS_KV.get(`room:${code}`);
  if (!raw) {
    return { ok: false, response: jsonResponse({ error: "Room not found" }, 404) };
  }

  let record: RoomRecord;
  try {
    record = JSON.parse(raw) as RoomRecord;
  } catch {
    return { ok: false, response: jsonResponse({ error: "Corrupt room record" }, 500) };
  }

  const presentedHash = await sha256Hex(token);
  const valid = timingSafeEqualBytes(fromHex(presentedHash), fromHex(record.revokeTokenHash));
  if (!valid) {
    return { ok: false, response: jsonResponse({ error: "Invalid revoke token" }, 403) };
  }

  return { ok: true, record };
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  const ip = getClientIp(request);
  const { success: burstAllowed } = await env.REGISTER_RATE_LIMITER.limit({
    key: `register:${ip}`,
  });
  if (!burstAllowed) {
    return jsonResponse(
      { error: "Rate limit exceeded (max 5 registrations per 10 minutes)" },
      429,
      { "Retry-After": String(REGISTER_WINDOW_SEC) }
    );
  }

  let body: { tunnelUrl?: unknown };
  try {
    body = (await request.json()) as { tunnelUrl?: unknown };
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const tunnelUrl = typeof body?.tunnelUrl === "string" ? body.tunnelUrl.trim() : "";
  if (!TUNNEL_URL_REGEX.test(tunnelUrl)) {
    return jsonResponse(
      { error: "tunnelUrl must match ^https://[a-z0-9-]+\\.trycloudflare\\.com$" },
      400
    );
  }

  const kvQuotaAllowed = await checkRegisterKvQuota(env, ip);
  if (!kvQuotaAllowed) {
    return jsonResponse(
      { error: "Rate limit exceeded (max 5 registrations per 10 minutes)" },
      429,
      { "Retry-After": String(REGISTER_WINDOW_SEC) }
    );
  }

  const healthy = await verifyTunnelHealth(tunnelUrl);
  if (!healthy) {
    return jsonResponse(
      { error: "Tunnel health check failed (expected HTTP 200 with { app: 'openjam' })" },
      422
    );
  }

  let code: string | null = null;
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
    const candidate = generateSixDigitCode();
    const existing = await env.ROOMS_KV.get(`room:${candidate}`);
    if (existing === null) {
      code = candidate;
      break;
    }
  }

  if (!code) {
    return jsonResponse({ error: "Failed to allocate unique room code, please retry" }, 503);
  }

  const revokeToken = generateRevokeToken();
  const revokeTokenHash = await sha256Hex(revokeToken);
  const record: RoomRecord = { tunnelUrl, revokeTokenHash };

  await env.ROOMS_KV.put(`room:${code}`, JSON.stringify(record), {
    expirationTtl: ROOM_TTL_SEC,
  });

  console.log(JSON.stringify({ event: "room_registered", code }));
  return jsonResponse({ code, revokeToken, expiresInSec: ROOM_TTL_SEC }, 201);
}

async function handleResolve(code: string, request: Request, env: Env): Promise<Response> {
  const ip = getClientIp(request);
  const { success } = await env.RESOLVE_RATE_LIMITER.limit({ key: `resolve:${ip}` });
  if (!success) {
    return jsonResponse(
      { error: "Rate limit exceeded (max 20 resolves per minute)" },
      429,
      { "Retry-After": "60" }
    );
  }

  if (!CODE_REGEX.test(code)) {
    return jsonResponse({ error: "Invalid room code format" }, 400);
  }

  const raw = await env.ROOMS_KV.get(`room:${code}`);
  if (!raw) {
    return jsonResponse({ error: "Room not found" }, 404);
  }

  try {
    const record = JSON.parse(raw) as RoomRecord;
    if (!record || typeof record.tunnelUrl !== "string" || !record.tunnelUrl) {
      return jsonResponse({ error: "Corrupt room record" }, 500);
    }
    return jsonResponse({ tunnelUrl: record.tunnelUrl }, 200);
  } catch {
    return jsonResponse({ error: "Corrupt room record" }, 500);
  }
}

async function handleHeartbeat(code: string, request: Request, env: Env): Promise<Response> {
  const auth = await verifyCodeAndToken(env, code, request);
  if (!auth.ok) return auth.response;

  await env.ROOMS_KV.put(`room:${code}`, JSON.stringify(auth.record), {
    expirationTtl: ROOM_TTL_SEC,
  });

  return jsonResponse({ ok: true, expiresInSec: ROOM_TTL_SEC }, 200);
}

async function handleTransfer(code: string, request: Request, env: Env): Promise<Response> {
  const auth = await verifyCodeAndToken(env, code, request);
  if (!auth.ok) return auth.response;

  let body: { tunnelUrl?: unknown };
  try {
    body = (await request.json()) as { tunnelUrl?: unknown };
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const tunnelUrl = typeof body?.tunnelUrl === "string" ? body.tunnelUrl.trim() : "";
  if (!TUNNEL_URL_REGEX.test(tunnelUrl)) {
    return jsonResponse(
      { error: "tunnelUrl must match ^https://[a-z0-9-]+\\.trycloudflare\\.com$" },
      400
    );
  }

  const healthy = await verifyTunnelHealth(tunnelUrl);
  if (!healthy) {
    return jsonResponse(
      { error: "New tunnel health check failed (expected HTTP 200 with { app: 'openjam' })" },
      422
    );
  }

  const newRevokeToken = generateRevokeToken();
  const newRevokeTokenHash = await sha256Hex(newRevokeToken);
  const updatedRecord: RoomRecord = {
    tunnelUrl,
    revokeTokenHash: newRevokeTokenHash,
  };

  await env.ROOMS_KV.put(`room:${code}`, JSON.stringify(updatedRecord), {
    expirationTtl: ROOM_TTL_SEC,
  });

  console.log(JSON.stringify({ event: "room_transferred", code }));
  return jsonResponse(
    {
      ok: true,
      code,
      tunnelUrl,
      revokeToken: newRevokeToken,
      expiresInSec: ROOM_TTL_SEC,
    },
    200
  );
}

async function handleDelete(code: string, request: Request, env: Env): Promise<Response> {
  const auth = await verifyCodeAndToken(env, code, request);
  if (!auth.ok) return auth.response;

  await env.ROOMS_KV.delete(`room:${code}`);
  console.log(JSON.stringify({ event: "room_revoked", code }));
  return jsonResponse({ ok: true }, 200);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (request.method === "POST" && path === "/api/register") {
      return handleRegister(request, env);
    }

    const resolveMatch = /^\/api\/resolve\/([^/]+)$/.exec(path);
    if (request.method === "GET" && resolveMatch) {
      return handleResolve(resolveMatch[1], request, env);
    }

    const heartbeatMatch = /^\/api\/heartbeat\/([^/]+)$/.exec(path);
    if (request.method === "POST" && heartbeatMatch) {
      return handleHeartbeat(heartbeatMatch[1], request, env);
    }

    const transferMatch = /^\/api\/transfer\/([^/]+)$/.exec(path);
    if (request.method === "POST" && transferMatch) {
      return handleTransfer(transferMatch[1], request, env);
    }

    const deleteMatch = /^\/api\/register\/([^/]+)$/.exec(path);
    if (request.method === "DELETE" && deleteMatch) {
      return handleDelete(deleteMatch[1], request, env);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

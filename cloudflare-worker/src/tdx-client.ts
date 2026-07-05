/**
 * TDX 運輸資料流通服務 client — OAuth2 + authenticated fetch helper。
 *
 * 狀態：✅ 實裝完成（2026-04-20）
 *
 * OAuth2 flow: client_credentials grant
 *   POST https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token
 *   Body (x-www-form-urlencoded):
 *     grant_type=client_credentials
 *     client_id={TDX_CLIENT_ID}
 *     client_secret={TDX_CLIENT_SECRET}
 *
 *   Response:
 *     { access_token, expires_in (86400), token_type: "Bearer" }
 *
 * Token 快取策略：
 *   - Worker isolate 內 module-scope 變數，存活跨多次 request（~數分鐘到數小時）
 *   - 過期前 60 秒視為需 refresh（避免邊界 race）
 *   - 跨 isolate 不共用（Cloudflare Workers 有多 isolate 平行）— token 端點很輕量，無需 KV
 *
 * API fetch：tdxFetch(env, path) 統一加 Authorization header，回傳解析好的 JSON
 */

import type { Env } from "./types";

const TDX_TOKEN_URL =
  "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token";
const TDX_API_BASE = "https://tdx.transportdata.tw/api/basic";

interface TdxTokenCache {
  token: string;
  /** unix ms，在此時間之前有效（已扣除 60s 安全邊際） */
  validUntilMs: number;
}

let cachedToken: TdxTokenCache | null = null;

export function hasTdxCredentials(env: Env): boolean {
  return Boolean(env.TDX_CLIENT_ID && env.TDX_CLIENT_SECRET);
}

/** 取 access_token。會自動處理 cache/refresh。 */
export async function getTdxToken(env: Env): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.validUntilMs) {
    return cachedToken.token;
  }
  if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
    throw new Error("TDX_CLIENT_ID / TDX_CLIENT_SECRET 未設定");
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: env.TDX_CLIENT_ID,
    client_secret: env.TDX_CLIENT_SECRET,
  });

  const res = await fetch(TDX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`TDX token fetch failed: ${res.status} ${txt.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    expires_in: number; // seconds
    token_type: string;
  };

  if (!data.access_token || typeof data.expires_in !== "number") {
    throw new Error("TDX token response malformed");
  }

  // 過期前 60 秒就認定需要 refresh，避免邊界 race
  const validSec = Math.max(60, data.expires_in - 60);
  cachedToken = {
    token: data.access_token,
    validUntilMs: Date.now() + validSec * 1000,
  };
  return cachedToken.token;
}

/** 把 token 過期標記清掉（測試 / 401 後強制重抓用） */
export function invalidateTdxToken(): void {
  cachedToken = null;
}

/**
 * 打 TDX API（會自動加 Authorization）。
 * 遇到 401 會清 token 再重試一次，避免 token 在 TDX 端提前失效。
 */
export async function tdxFetch<T = unknown>(
  env: Env,
  path: string,
  retryOn401 = true,
): Promise<T> {
  const token = await getTdxToken(env);
  const url = `${TDX_API_BASE}${path}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  if (res.status === 401 && retryOn401) {
    // Token 可能被 TDX 提前失效，清掉 cache 再試一次
    invalidateTdxToken();
    return tdxFetch<T>(env, path, false);
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`TDX ${path}: HTTP ${res.status} ${txt.slice(0, 200)}`);
  }

  return (await res.json()) as T;
}

// ──────────────────────────────────────────────────
// 簡易記憶體快取 — Worker isolate 內存活跨 request
// TDX 個人會員 rate limit 約 50 req/hour/endpoint，必須積極快取。
// 這個 isolate 可能被釋放，但活著時同 URL 只打一次。
// ──────────────────────────────────────────────────

interface CacheEntry<T> {
  data: T;
  expiresAtMs: number;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();
// 同 URL 同時多個 request 時,只發一次 upstream,其他等 promise
const inflight = new Map<string, Promise<unknown>>();

function cacheGet<T>(key: string): T | null {
  const e = memoryCache.get(key);
  if (!e) return null;
  if (Date.now() > e.expiresAtMs) {
    memoryCache.delete(key);
    return null;
  }
  return e.data as T;
}

function cacheSet<T>(key: string, data: T, ttlSec: number): void {
  memoryCache.set(key, {
    data,
    expiresAtMs: Date.now() + ttlSec * 1000,
  });
}

/**
 * 帶 cache 的 tdxFetch。
 *   - ttlSec: 快取秒數（靜態資料可以很長，例如站點 / 路線 = 86400s）
 *   - 短時間內同 URL 的並行 request 會共用 promise（避免同時打多次 upstream）
 *   - 429 錯誤不會被 cache（讓 frontend 自動 retry）
 */
export async function tdxFetchCached<T = unknown>(
  env: Env,
  path: string,
  ttlSec: number,
): Promise<T> {
  const cached = cacheGet<T>(path);
  if (cached !== null) return cached;

  const pending = inflight.get(path);
  if (pending) return pending as Promise<T>;

  const promise = (async () => {
    try {
      const data = await tdxFetch<T>(env, path);
      cacheSet(path, data, ttlSec);
      return data;
    } finally {
      inflight.delete(path);
    }
  })();

  inflight.set(path, promise);
  return promise as Promise<T>;
}

/** 讓 index.ts 的 health endpoint 可以回報 cache 狀態 */
export function getCacheStats(): { entries: number; keys: string[] } {
  return {
    entries: memoryCache.size,
    keys: Array.from(memoryCache.keys()).slice(0, 20),
  };
}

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

import type { Env } from "./types.js";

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

// ──────────────────────────────────────────────────
// Rate limit 追蹤
//
// TDX 個人會員的真實限制是**每分鐘 5 次**（不是專案各處註解寫的每小時 50 次，
// 那個數字是錯的）。2026-08-20 實測，response header 直接寫著：
//
//   ratelimit-limit: 5
//   ratelimit-remaining: 4
//   ratelimit-reset: 18            ← 距離視窗重置的秒數
//   x-ratelimit-limit-minute: 5
//
// 意思是總量其實很寬（5 × 60 = 300/hr），但**任何 60 秒視窗內只能打 5 次**。
// 所以危險的不是「打太多」而是「打太快」，尤其是併發。
//
// 這裡把 header 記下來，讓 cron 預熱能主動讓路給使用者的即時查詢。
// ──────────────────────────────────────────────────

interface RateLimitState {
  /** 這個視窗還剩幾次 */
  remaining: number;
  /** 視窗重置的 unix ms */
  resetAtMs: number;
}

let rateLimit: RateLimitState | null = null;

function recordRateLimit(res: Response): void {
  const remainingRaw =
    res.headers.get("x-ratelimit-remaining-minute") ??
    res.headers.get("ratelimit-remaining");
  const resetRaw = res.headers.get("ratelimit-reset");
  if (remainingRaw === null) return;

  const remaining = Number(remainingRaw);
  if (!Number.isFinite(remaining)) return;

  const resetSec = Number(resetRaw);
  rateLimit = {
    remaining,
    resetAtMs: Date.now() + (Number.isFinite(resetSec) ? resetSec : 60) * 1000,
  };
}

/** 給 health endpoint / 測試看目前狀態 */
export function getRateLimitState(): RateLimitState | null {
  return rateLimit ? { ...rateLimit } : null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 等到這個視窗至少還剩 `reserve + 1` 次才回來 —— 也就是「留 reserve 次給別人」。
 *
 * cron 預熱用這個讓路給使用者的 ETA 查詢：使用者盯著站牌時每分鐘會用掉 2-3 次，
 * 預熱只吃剩下的。沒有這層的話，預熱一跑使用者的 ETA 就會開始 429。
 *
 * 沒有 rate limit 資訊時（第一次呼叫前）直接放行，讓第一發去把 header 帶回來。
 */
export async function awaitRateBudget(reserve: number): Promise<void> {
  if (!rateLimit) return;
  if (rateLimit.remaining > reserve) return;

  const waitMs = rateLimit.resetAtMs - Date.now();
  if (waitMs <= 0) {
    // 視窗早就過了，狀態是舊的，直接放行讓下一發更新它
    rateLimit = null;
    return;
  }
  console.log(
    `[rate] 剩 ${rateLimit.remaining} 次（保留 ${reserve} 給使用者），等 ${Math.ceil(waitMs / 1000)}s`,
  );
  await sleep(waitMs + 250); // 多等一點，避開邊界
  rateLimit = null;
}

interface TdxFetchOptions {
  /** 401 時清 token 重試一次。預設 true */
  retryOn401?: boolean;
  /** 429 時等視窗重置再重試一次。只給 cron 預熱用，使用者請求不該卡在這裡 */
  retryOn429?: boolean;
}

/**
 * 打 TDX API（會自動加 Authorization）。
 * 遇到 401 會清 token 再重試一次，避免 token 在 TDX 端提前失效。
 */
export async function tdxFetch<T = unknown>(
  env: Env,
  path: string,
  opts: TdxFetchOptions = {},
): Promise<T> {
  const { retryOn401 = true, retryOn429 = false } = opts;
  const token = await getTdxToken(env);
  const url = `${TDX_API_BASE}${path}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  recordRateLimit(res);

  if (res.status === 401 && retryOn401) {
    // Token 可能被 TDX 提前失效，清掉 cache 再試一次
    invalidateTdxToken();
    return tdxFetch<T>(env, path, { ...opts, retryOn401: false });
  }

  if (res.status === 429 && retryOn429) {
    const resetSec = Number(res.headers.get("ratelimit-reset"));
    const waitMs = (Number.isFinite(resetSec) ? resetSec : 60) * 1000 + 250;
    console.log(`[rate] ${path} 撞到 429，等 ${Math.ceil(waitMs / 1000)}s 重試`);
    await sleep(waitMs);
    rateLimit = null;
    return tdxFetch<T>(env, path, { ...opts, retryOn429: false });
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`TDX ${path}: HTTP ${res.status} ${txt.slice(0, 200)}`);
  }

  return (await res.json()) as T;
}

// ──────────────────────────────────────────────────
// 簡易記憶體快取 — Worker isolate 內存活跨 request
// TDX 個人會員 rate limit 是每分鐘 5 次（見下方 Rate limit 追蹤區塊），必須積極快取。
// 這個 isolate 可能被釋放，但活著時同 URL 只打一次。
// ──────────────────────────────────────────────────

interface CacheEntry<T> {
  data: T;
  expiresAtMs: number;
  /** 原始 TTL（毫秒），用來回推這筆資料是什麼時候抓的 */
  ttlMs: number;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();
// 同 URL 同時多個 request 時,只發一次 upstream,其他等 promise
const inflight = new Map<string, Promise<unknown>>();

/**
 * 序列化「真正打到 TDX 網路」的呼叫。
 *
 * 為什麼閘門要放在這裡而不是呼叫端：
 *
 * `searchStopsByName` 對 6 個城市、`searchNearbyStops` 對 3 個、
 * `decorateWithRoutesAndETAs` 對每個城市的路線索引與 ETA，全都用 `Promise.all`。
 * 那些併發**在 KV 命中時是對的** —— KV 讀不吃 TDX 額度，改成循序只會讓正常
 * 情況變慢（一個城市約 4 MB，6 個循序讀很有感）。而 cron 讓 17 個縣市 24 小時
 * 都是熱的，KV 命中才是常態。
 *
 * 危險的只有 KV miss 之後那個真正的網路呼叫。2026-08-20 線上 cron 全面 429，
 * 根因就是每個城市併發 3 個 request。把閘門下在這一層，**呼叫端可以維持併發，
 * 只有實際 miss 的那幾個會排隊**，兩邊都拿到。
 *
 * ⚠️ 這不是萬靈丹：6 個城市全部 miss 時，循序打完仍在同一個 60 秒視窗內，
 * 6 > 5 還是會有一個 429。差別是「有秩序地失敗一個」而不是「一次噴 6 個」，
 * 而且失敗現在會回報成 partial.failedCities，不再靜默。
 * 真正的解法是把站名索引預先建好丟 KV，讓搜尋只讀一個小 key（見待辦）。
 */
let tdxGate: Promise<void> = Promise.resolve();

function enqueueTdx<T>(fn: () => Promise<T>): Promise<T> {
  const run = tdxGate.then(fn);
  // 關鍵是這一行：把成功與失敗都中和掉，讓 tdxGate 永遠是 resolved。
  // 少了它，一個失敗的呼叫會讓整條鏈變成 rejected，後續全部不執行。
  // （`run` 本身仍保有原始的成功/失敗，呼叫端拿到的是真實結果。）
  tdxGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function cacheGet<T>(key: string): T | null {
  const e = memoryCache.get(key);
  if (!e) return null;
  // 過期就不給，但**刻意不刪掉** —— 額度見底時要拿它當 stale fallback。
  // 見 cacheGetStale 與 MAX_STALE_MS。
  if (Date.now() > e.expiresAtMs) return null;
  return e.data as T;
}

/**
 * 過期資料最多還能用多久。
 *
 * 只在 TDX 額度見底時派上用場：與其讓使用者看到空白，不如給他 2 分鐘前的
 * 到站時間並明講「這是舊的」。公車 ETA 超過 2 分鐘就沒有參考價值了，
 * 再舊不如不給。
 */
const MAX_STALE_MS = 120_000;

function cacheGetStale<T>(key: string): { data: T; ageMs: number } | null {
  const e = memoryCache.get(key);
  if (!e) return null;
  const ageMs = Date.now() - (e.expiresAtMs - e.ttlMs);
  if (Date.now() - e.expiresAtMs > MAX_STALE_MS) {
    memoryCache.delete(key); // 太舊了，這時候才真的清掉
    return null;
  }
  return { data: e.data as T, ageMs };
}

function cacheSet<T>(key: string, data: T, ttlSec: number): void {
  memoryCache.set(key, {
    data,
    expiresAtMs: Date.now() + ttlSec * 1000,
    ttlMs: ttlSec * 1000,
  });
}

// ──────────────────────────────────────────────────
// 第二層：KV 快取 — 跨 isolate 持久化
//
// 記憶體快取只活在單一 isolate 內，isolate 被回收就整個消失。KV 這層讓
// 靜態快照真的活滿 TTL，冷 isolate 不必重抓整城市。
//
// 只有靜態資料進 KV：
//   - KV 的 expirationTtl 下限是 60s，15s 的 ETA 放不進去
//   - ETA 每 15s 就換一份，寫 KV 只是白花寫入配額
// ──────────────────────────────────────────────────

/** 低於此 TTL 的資料不進 KV（ETA 走純記憶體） */
const KV_MIN_TTL_SEC = 3600;
/** KV 單筆上限 25 MB，留安全邊際；超過就跳過寫入（仍會正常回資料） */
const KV_MAX_VALUE_BYTES = 20 * 1024 * 1024;
/**
 * KV key 前綴。**改變快取值的格式時一定要升版**，否則舊 isolate 寫的舊格式
 * 會被新 code 當成新格式讀走。
 *
 * v1 → v2（2026-08-21）：城市站點從「TDX 原始回應」改存「精簡 array-of-arrays」，
 * 同時修掉 $top=9999 的資料截斷。舊的 v1 key 沒人讀，24 小時內 TTL 到期自動消失。
 */
const KV_PREFIX = "tdx:v2:";
/** KV key 上限 512 bytes，過長的 path（帶 OData filter）改用 hash */
const KV_KEY_MAX_CHARS = 400;

/** FNV-1a 32-bit — 只用來縮短過長的 key，不需要密碼學強度 */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * export 是為了讓測試能預先塞出「正確的」KV key。
 * 測試自己重刻一份前綴的話，升版時測試會假裝 KV miss，卻只是預熱塞錯 key。
 */
export function kvKey(path: string): string {
  return path.length > KV_KEY_MAX_CHARS
    ? `${KV_PREFIX}h:${fnv1a(path)}`
    : `${KV_PREFIX}${path}`;
}

/** KV 存的封套：帶絕對過期時間，讀回來時記憶體 TTL 才能對齊剩餘壽命 */
interface KvEnvelope<T> {
  d: T;
  /** unix ms */
  e: number;
}

function usesKv(env: Env, ttlSec: number): boolean {
  return Boolean(env.CACHE) && ttlSec >= KV_MIN_TTL_SEC;
}

/** 讀 KV。任何失敗都當成 miss — 快取層絕不能讓主流程掛掉。 */
async function kvGet<T>(env: Env, path: string): Promise<{ data: T; remainingSec: number } | null> {
  try {
    const raw = await env.CACHE!.get<KvEnvelope<T>>(kvKey(path), "json");
    if (!raw || typeof raw.e !== "number") return null;
    const remainingMs = raw.e - Date.now();
    // KV 的 expirationTtl 理論上已清掉過期資料，這裡是雙保險
    if (remainingMs <= 0) return null;
    return { data: raw.d, remainingSec: Math.max(1, Math.floor(remainingMs / 1000)) };
  } catch (e) {
    console.error(`[kv get] ${path}:`, (e as Error).message);
    return null;
  }
}

/**
 * 寫 KV。同樣吞掉所有錯誤。
 *
 * 注意：大小上限一定要量「UTF-8 byte 數」而不是 String.length。JS 的 length
 * 是 UTF-16 code unit，一個中文字算 1，但 UTF-8 要 3 bytes。站名路線名幾乎
 * 全是中文，用 length 判斷會嚴重低估，可能放行一筆實際超過 KV 25MB 上限的
 * 資料，然後在 put 時才被 KV 打回來。
 *
 * 所以這裡先 encode 成 Uint8Array，量 byteLength，再把同一份 buffer 交給 KV
 * （KV 接受 ArrayBufferView），不會為了量大小而多編碼一次。
 */
async function kvPut<T>(env: Env, path: string, data: T, ttlSec: number): Promise<void> {
  try {
    const body = JSON.stringify({ d: data, e: Date.now() + ttlSec * 1000 } satisfies KvEnvelope<T>);
    const bytes = new TextEncoder().encode(body);
    if (bytes.byteLength > KV_MAX_VALUE_BYTES) {
      console.warn(
        `[kv put] ${path} 太大 (${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB)，略過`,
      );
      return;
    }
    await env.CACHE!.put(kvKey(path), bytes, { expirationTtl: ttlSec });
  } catch (e) {
    console.error(`[kv put] ${path}:`, (e as Error).message);
  }
}

/**
 * 帶 cache 的 tdxFetch。三層：記憶體 → KV → TDX。
 *   - ttlSec: 快取秒數（靜態資料可以很長，例如站點 / 路線 = 86400s）
 *   - ttlSec >= 3600 且有綁 KV 時才會走 KV，ETA(15s) 只走記憶體
 *   - 短時間內同 URL 的並行 request 會共用 promise（避免同時打多次 upstream）
 *   - 錯誤不會被 cache（讓 frontend 自動 retry）
 *
 * 註：KV 寫入是 await 的，會讓「完全 miss」那一次多幾十毫秒。沒有改用
 * ctx.waitUntil 是因為那要把 ctx 一路穿過 tdx-endpoints 的每個函式，
 * 為了 miss path 的幾十毫秒不值得。miss 本來就要等 TDX 回應。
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
      if (usesKv(env, ttlSec)) {
        const hit = await kvGet<T>(env, path);
        if (hit) {
          // 記憶體 TTL 對齊 KV 的剩餘壽命，不要無條件續 24h
          cacheSet(path, hit.data, hit.remainingSec);
          return hit.data;
        }
      }
      // 只有真的要打網路才進閘門排隊；KV 命中的路徑完全不受影響
      const data = await enqueueTdx(() => tdxFetch<T>(env, path));
      cacheSet(path, data, ttlSec);
      if (usesKv(env, ttlSec)) await kvPut(env, path, data, ttlSec);
      return data;
    } finally {
      inflight.delete(path);
    }
  })();

  inflight.set(path, promise);
  return promise as Promise<T>;
}

/**
 * 強制重抓並覆寫兩層快取，給 cron 預熱用。
 *
 * 為什麼不直接用 tdxFetchCached：那個函式命中 KV 就不打 TDX，cron 會變成
 * no-op，KV 到期後就出現空窗。預熱必須每次都拿新資料並重設 TTL。
 *
 * `reserveForUsers`：打之前先確認這個 60 秒視窗還留得下這麼多次給使用者。
 * 預熱可以慢慢來，使用者的 ETA 不行。
 */
/** 使用者請求要保留的最低 TDX 餘額。低於這個就寧可給舊資料，不再刷新。 */
const MIN_BUDGET_FOR_REFRESH = 1;

export interface StaleAware<T> {
  data: T;
  /** true 代表這是過期資料 */
  stale: boolean;
  /** 資料抓到現在過了幾秒（只有 stale 時有意義） */
  ageSec?: number;
}

/**
 * 給**使用者即時查詢**用的取用方式：額度見底時回過期快取而不是硬打 TDX。
 *
 * 為什麼需要：ETA 的 TTL 只有 20 秒，而快取 key 是站牌清單。只要把座標稍微
 * 變一下就會產生不同的站牌組合、不同的 key、一次新的 TDX 呼叫 ——
 * **變十幾組座標就能把整分鐘的額度打光，而合法使用者會跟著一起 429**。
 *
 * 所以在 client 這層設一個底：剩餘額度低於 MIN_BUDGET_FOR_REFRESH 時，
 * 不為了刷新一筆 ETA 把最後的額度用掉，改回最多 MAX_STALE_MS 內的舊資料
 * 並標記 stale。使用者看到「2 分鐘前的到站時間」，總比看到空白好。
 *
 * 沒有可用的舊資料時仍會正常去打（可能 429，由上層回報成錯誤）。
 */
export async function tdxFetchCachedStaleOk<T = unknown>(
  env: Env,
  path: string,
  ttlSec: number,
): Promise<StaleAware<T>> {
  const fresh = cacheGet<T>(path);
  if (fresh !== null) return { data: fresh, stale: false };

  const budget = rateLimit;
  if (
    budget &&
    budget.remaining <= MIN_BUDGET_FOR_REFRESH &&
    Date.now() < budget.resetAtMs
  ) {
    const old = cacheGetStale<T>(path);
    if (old) {
      const ageSec = Math.round(old.ageMs / 1000);
      console.warn(
        `[rate] 額度剩 ${budget.remaining}，${path} 改用 ${ageSec}s 前的快取（stale）`,
      );
      return { data: old.data, stale: true, ageSec };
    }
  }

  return { data: await tdxFetchCached<T>(env, path, ttlSec), stale: false };
}

/**
 * 呼叫端自己組多次請求時（例如分頁）用的取用方式：值由 `produce` 產生，
 * 但快取、KV、inflight 去重跟 `tdxFetchCached` 完全一樣。
 *
 * `produce` 收到的 `fetchPage` 已經過閘門序列化，不會自己造成併發爆量。
 */
export type GatedFetch = <T>(path: string) => Promise<T>;

export async function cachedCompute<T>(
  env: Env,
  cacheKey: string,
  ttlSec: number,
  produce: (fetchPage: GatedFetch) => Promise<T>,
): Promise<T> {
  const cached = cacheGet<T>(cacheKey);
  if (cached !== null) return cached;

  const pending = inflight.get(cacheKey);
  if (pending) return pending as Promise<T>;

  const promise = (async () => {
    try {
      if (usesKv(env, ttlSec)) {
        const hit = await kvGet<T>(env, cacheKey);
        if (hit) {
          cacheSet(cacheKey, hit.data, hit.remainingSec);
          return hit.data;
        }
      }
      const fetchPage: GatedFetch = <R>(path: string) =>
        enqueueTdx(() => tdxFetch<R>(env, path));
      const data = await produce(fetchPage);
      cacheSet(cacheKey, data, ttlSec);
      if (usesKv(env, ttlSec)) await kvPut(env, cacheKey, data, ttlSec);
      return data;
    } finally {
      inflight.delete(cacheKey);
    }
  })();

  inflight.set(cacheKey, promise);
  return promise as Promise<T>;
}

/**
 * `cachedCompute` 的強制刷新版，給 cron 預熱用。
 *
 * **每一頁之前都會讓路**（不是只讓一次）—— 分頁的城市要打好幾個 request，
 * 只在開頭讓一次的話，後面幾頁照樣會把使用者的額度吃光。
 */
export async function refreshCompute<T>(
  env: Env,
  cacheKey: string,
  ttlSec: number,
  reserveForUsers: number,
  produce: (fetchPage: GatedFetch) => Promise<T>,
): Promise<T> {
  const fetchPage: GatedFetch = async <R>(path: string) => {
    if (reserveForUsers > 0) await awaitRateBudget(reserveForUsers);
    return enqueueTdx(() => tdxFetch<R>(env, path, { retryOn429: true }));
  };
  const data = await produce(fetchPage);
  cacheSet(cacheKey, data, ttlSec);
  if (usesKv(env, ttlSec)) await kvPut(env, cacheKey, data, ttlSec);
  return data;
}

/**
 * 只讀快取（記憶體 → KV），沒有就回 null。**不會去打 TDX。**
 *
 * 用途：呼叫端想先問「有沒有更好的那一份」再決定要不要退而求其次。
 */
export async function cachedPeek<T>(
  env: Env,
  cacheKey: string,
  ttlSec: number,
): Promise<T | null> {
  const hit = cacheGet<T>(cacheKey);
  if (hit !== null) return hit;
  if (!usesKv(env, ttlSec)) return null;
  const kv = await kvGet<T>(env, cacheKey);
  if (!kv) return null;
  cacheSet(cacheKey, kv.data, kv.remainingSec);
  return kv.data;
}

/**
 * 直接寫快取（記憶體 + KV）。
 *
 * 用途：值已經在手上，而且要存的 key 跟當初算它的 key 不一樣
 * （例：抓回來才發現「第一頁」其實就是全部，那它該升格存成完整版）。
 */
export async function cachePut<T>(
  env: Env,
  cacheKey: string,
  data: T,
  ttlSec: number,
): Promise<void> {
  cacheSet(cacheKey, data, ttlSec);
  if (usesKv(env, ttlSec)) await kvPut(env, cacheKey, data, ttlSec);
}

export async function tdxRefreshCached<T = unknown>(
  env: Env,
  path: string,
  ttlSec: number,
  reserveForUsers = 0,
): Promise<T> {
  if (reserveForUsers > 0) await awaitRateBudget(reserveForUsers);
  const data = await enqueueTdx(() => tdxFetch<T>(env, path, { retryOn429: true }));
  cacheSet(path, data, ttlSec);
  if (usesKv(env, ttlSec)) await kvPut(env, path, data, ttlSec);
  return data;
}

/**
 * 清空這個 isolate 內的所有快取狀態：記憶體快取、in-flight 去重、
 * 以及 rate limit 追蹤。**不動 KV。**
 *
 * 用途：測試要在同一個 process 內模擬「全新的 isolate」，以及線上真的需要
 * 強制 refresh 時的逃生門。正常請求路徑不會用到。
 */
export function clearMemoryCache(): void {
  memoryCache.clear();
  inflight.clear();
  tdxGate = Promise.resolve();
  rateLimit = null;
}

/** 讓 index.ts 的 health endpoint 可以回報 cache 狀態 */
export function getCacheStats(): { entries: number; keys: string[] } {
  return {
    entries: memoryCache.size,
    keys: Array.from(memoryCache.keys()).slice(0, 20),
  };
}

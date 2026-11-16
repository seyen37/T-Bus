/**
 * Commuter Mode API — Cloudflare Worker
 *
 * 路徑：
 *   GET /commuter-api/nearby?lat&lon&radius
 *   GET /commuter-api/search?q
 *   GET /commuter-api/eta?stop_id
 *   GET /commuter-api/stop/:stopId
 *   GET /commuter-api/health
 *
 * 資料來源策略：
 *   - TDX 憑證存在 → 走真實 TDX API（tdx-endpoints.ts）
 *   - 缺憑證 → fallback 到 mock-data.ts 的雙北假資料
 *
 * 回應 header `X-Data-Source: tdx | mock` 讓前端知道資料來源。
 */

import type { BusStopDetail, Env } from "./types.js";
import {
  MOCK_STOPS,
  MOCK_ROUTES_AT_STOP,
  haversineMeters,
  mockETAForStop,
} from "./mock-data.js";
import { hasTdxCredentials, getTdxToken, getRateLimitState } from "./tdx-client.js";
import {
  searchNearbyStops,
  searchStopsByName,
  UpstreamUnavailableError,
  getStopDetail as tdxGetStopDetail,
  getStopETA,
  warmScheduledCities,
} from "./tdx-endpoints.js";
import { corsHeaders, handlePreflight } from "./cors.js";

// ──────────────────────────────────────────────────
// 工具
// ──────────────────────────────────────────────────
function json(
  data: unknown,
  origin: string | null,
  env: Env,
  init: ResponseInit = {},
): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Data-Source": hasTdxCredentials(env) ? "tdx" : "mock",
      ...corsHeaders(origin, env.ALLOWED_ORIGINS),
      ...init.headers,
    },
  });
}

function errorJson(
  message: string,
  status: number,
  origin: string | null,
  env: Env,
): Response {
  return json({ error: message }, origin, env, { status });
}

function parseFloatOr(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 把「部分上游失敗」攤成回應裡的選填欄位。
 *
 * 兩種降級要分開講，因為對使用者的意義完全不同：
 *   failedCities   — 這些縣市的站牌**完全不會出現**在結果裡
 *   degradedCities — 站牌在，但 routes / 終點 / ETA 是空的
 *   etaStale       — 站牌與路線都在，但 ETA 是舊的（TDX 額度見底時的降級）
 *
 * 全部正常時不會有這個欄位，所以對前端是向後相容的。
 */
function partialOf(r: {
  failedCities: string[];
  degradedCities: string[];
  truncatedCities?: string[];
  etaStale?: boolean;
  etaAgeSec?: number;
}) {
  const truncated = r.truncatedCities ?? [];
  const any =
    r.failedCities.length > 0 ||
    r.degradedCities.length > 0 ||
    truncated.length > 0 ||
    r.etaStale === true;
  if (!any) return {};
  return {
    partial: {
      ...(r.failedCities.length > 0 ? { failedCities: r.failedCities } : {}),
      ...(r.degradedCities.length > 0 ? { degradedCities: r.degradedCities } : {}),
      // 站牌有，但只有第一頁。跟 failedCities（完全沒有）與 degradedCities
      // （站牌在、路線/ETA 缺）是三件不同的事，合併講前端就分不出來。
      ...(truncated.length > 0
        ? { truncatedCities: truncated, truncatedReason: "awaiting_warm" }
        : {}),
      ...(r.etaStale
        ? {
            etaStale: true,
            etaAgeSec: r.etaAgeSec,
            etaStaleReason: "rate_limited",
          }
        : {}),
    },
  };
}

/**
 * 上游錯誤一律回 502，**絕不回 200 加空陣列**。
 *
 * 2026-08-20 憑證設錯時，API 回的是 HTTP 200、20 筆站牌、routes 全空，
 * 從回應完全看不出上游有問題。前端也分不出「附近真的沒站牌」與「TDX 掛了」。
 */
function upstreamError(
  e: unknown,
  label: string,
  origin: string | null,
  env: Env,
): Response {
  const msg = (e as Error).message;
  if (e instanceof UpstreamUnavailableError) {
    console.error(`[${label}] 上游全數失敗:`, e.cities.join(", "));
    return json(
      { error: "upstream unavailable", failedCities: e.cities },
      origin,
      env,
      { status: 502 },
    );
  }
  console.error(`[${label}] fail:`, msg);
  return errorJson(`upstream error: ${msg}`, 502, origin, env);
}

/**
 * TDX 額度狀態，給 /health 用。
 *
 * **永遠回物件，不回 null。** 冷 isolate 還沒打過 TDX API 時沒有額度資料，
 * 但 `null` 這個值是含糊的 —— 它可能被讀成「沒有限制」而不是「還沒有資料」。
 * 用 `known: false` 明講是哪一種。
 *
 * （同一類問題在這個專案出現過好幾次：`1` 被讀成「有東西只是不多」、
 * 「還在跑」跟「卡住了」的輸出長得一樣。含糊的值比錯的值更難查。）
 */
function rateLimitInfo() {
  const rate = getRateLimitState();
  if (!rate) {
    return {
      known: false,
      note: "此 isolate 尚未呼叫過 TDX API，因此沒有額度資料。這不代表沒有限制。",
    };
  }
  return {
    known: true,
    remaining: rate.remaining,
    resetInSec: Math.max(0, Math.round((rate.resetAtMs - Date.now()) / 1000)),
  };
}

/**
 * IP 限流。超過就回 429，不進到任何 handler。
 *
 * 為什麼要有：Worker 是公開的，CORS 只擋瀏覽器擋不住 curl。沒有這層的話，
 * 任何人都能直接打 API 把 Cloudflare 的 10 萬請求/日與 KV 額度耗掉。
 *
 * ⚠️ **這層擋不住 TDX 額度被打光。** 計數器是 per-colo，分散來源會拿到多份
 * 額度；而且 ETA 的快取 key 是站牌清單，變十幾組座標就能在單一 colo 的
 * 限額內把 TDX 那分鐘的 5 次用完。真正把 TDX 損害封頂的是 client 層的
 * `tdxFetchCachedStaleOk`（額度見底改回過期快取）。兩層各管各的。
 *
 * 沒綁 binding 時（本機、測試）直接放行。
 */
async function rateLimitOk(request: Request, env: Env): Promise<boolean> {
  if (!env.RATE_LIMITER) return true;
  // Cloudflare 文件不建議用 IP 當 key（會共用、會變動），但對外公開的
  // 匿名 API 沒有更好的識別碼。寧可有一層粗的，也不要完全沒有。
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  try {
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    return success;
  } catch (e) {
    // 限流器自己壞掉不該讓整個服務不可用
    console.error("[ratelimit] binding 失敗，放行:", (e as Error).message);
    return true;
  }
}

// ──────────────────────────────────────────────────
// Handlers — nearby
// ──────────────────────────────────────────────────
async function handleNearby(
  url: URL,
  origin: string | null,
  env: Env,
): Promise<Response> {
  const lat = parseFloatOr(url.searchParams.get("lat"), NaN);
  const lon = parseFloatOr(url.searchParams.get("lon"), NaN);
  const radiusM = parseFloatOr(url.searchParams.get("radius"), 500);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return errorJson("lat/lon required and must be numeric", 400, origin, env);
  }

  try {
    if (!hasTdxCredentials(env)) {
      const stops = MOCK_STOPS.map((s) => ({
        ...s,
        distanceM: haversineMeters(lat, lon, s.lat, s.lon),
      }))
        .filter((s) => s.distanceM! <= radiusM)
        .sort((a, b) => a.distanceM! - b.distanceM!);
      return json({ stops, query: { lat, lon, radiusM } }, origin, env);
    }

    const r = await searchNearbyStops(env, lat, lon, radiusM);
    return json(
      { stops: r.stops, query: { lat, lon, radiusM }, ...partialOf(r) },
      origin,
      env,
    );
  } catch (e) {
    return upstreamError(e, "nearby", origin, env);
  }
}

// ──────────────────────────────────────────────────
// Handlers — search
// ──────────────────────────────────────────────────
async function handleSearch(
  url: URL,
  origin: string | null,
  env: Env,
): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length === 0) return json({ stops: [] }, origin, env);
  if (q.length > 50) return errorJson("q too long", 400, origin, env);

  try {
    if (!hasTdxCredentials(env)) {
      const qLower = q.toLowerCase();
      const stops = MOCK_STOPS.filter(
        (s) =>
          s.stopNameZh.includes(q) ||
          s.stopNameEn.toLowerCase().includes(qLower),
      ).slice(0, 20);
      return json({ stops }, origin, env);
    }

    const r = await searchStopsByName(env, q);
    return json({ stops: r.stops, ...partialOf(r) }, origin, env);
  } catch (e) {
    return upstreamError(e, "search", origin, env);
  }
}

// ──────────────────────────────────────────────────
// Handlers — ETA
// ──────────────────────────────────────────────────
async function handleETA(
  url: URL,
  origin: string | null,
  env: Env,
): Promise<Response> {
  const stopId = url.searchParams.get("stop_id");
  if (!stopId) return errorJson("stop_id required", 400, origin, env);

  try {
    if (!hasTdxCredentials(env)) {
      return json(
        { stopId, fetchedAt: new Date().toISOString(), etas: mockETAForStop(stopId) },
        origin,
        env,
      );
    }

    const r = await getStopETA(env, stopId);
    return json(
      {
        stopId,
        fetchedAt: new Date().toISOString(),
        etas: r.etas,
        // 額度見底時給的是舊資料，一定要講，否則使用者會以為公車真的還有那麼久
        ...(r.stale
          ? { stale: true, staleAgeSec: r.ageSec, staleReason: "rate_limited" }
          : {}),
      },
      origin,
      env,
    );
  } catch (e) {
    const msg = (e as Error).message;
    console.error("[eta] fail:", msg);
    return errorJson(`upstream error: ${msg}`, 502, origin, env);
  }
}

// ──────────────────────────────────────────────────
// Handlers — stop detail
// ──────────────────────────────────────────────────
async function handleStopDetail(
  stopId: string,
  origin: string | null,
  env: Env,
): Promise<Response> {
  try {
    if (hasTdxCredentials(env)) {
      const detail = await tdxGetStopDetail(env, stopId);
      if (!detail) return errorJson("stop not found", 404, origin, env);
      return json(detail, origin, env);
    }
    const stop = MOCK_STOPS.find((s) => s.stopId === stopId);
    if (!stop) return errorJson("stop not found", 404, origin, env);
    const detail: BusStopDetail = {
      ...stop,
      routes: MOCK_ROUTES_AT_STOP[stopId] ?? [],
    };
    return json(detail, origin, env);
  } catch (e) {
    const msg = (e as Error).message;
    console.error("[stopDetail] fail:", msg);
    return errorJson(`upstream error: ${msg}`, 502, origin, env);
  }
}

// ──────────────────────────────────────────────────
// Handlers — health
// ──────────────────────────────────────────────────
/**
 * 健康檢查 —— 會**真的去換一次 token**，不是只看環境變數有沒有填。
 *
 * 為什麼：舊版只檢查 `hasTdxCredentials()`（兩個變數非空），所以 2026-08-20
 * 憑證貼錯欄位、線上一路回 `invalid_client` 的時候，它照樣回 `source: tdx`
 * 說一切正常，把排查方向整個帶偏，最後是靠 `wrangler tail` 才找到真相。
 * **一個只會說好話的健康檢查，比沒有健康檢查更糟。**
 *
 * ⚠️ 但「憑證錯」和「被限流」一定要分開講。2026-08-21 第一版把兩者都寫成
 * `auth: "failed"`，結果線上回報憑證壞掉，實際上憑證好好的、只是 token
 * endpoint 撞到 429。**一個把人導向錯誤方向的訊息，跟說謊沒有兩樣。**
 *
 * 成本：換 token **也吃 TDX 額度**（同上，實測撞過 429）。token 有快取
 * （依 expires_in），暖的時候是零成本；冷 isolate 才會真的打一次。
 * 額度已知見底時直接不打，不跟使用者的查詢搶最後一次。
 */
async function handleHealth(origin: string | null, env: Env): Promise<Response> {
  const timestamp = new Date().toISOString();

  if (!hasTdxCredentials(env)) {
    // 沒設憑證是刻意的 fallback（本機開發），不算不健康
    return json(
      {
        ok: true,
        source: "mock",
        tdx: { configured: false },
        mockStopsCount: MOCK_STOPS.length,
        timestamp,
      },
      origin,
      env,
    );
  }

  // 額度見底就不要為了健康檢查再去搶最後一次
  const rate = getRateLimitState();
  if (rate && rate.remaining <= 0 && Date.now() < rate.resetAtMs) {
    return json(
      {
        ok: false,
        source: "tdx",
        tdx: {
          configured: true,
          auth: "unverified",
          reason: "rate_limited",
          note: "額度用盡，這一輪沒有去驗證憑證。憑證本身可能是好的。",
        },
        rateLimit: rateLimitInfo(),
        timestamp,
      },
      origin,
      env,
      { status: 503 },
    );
  }

  try {
    await getTdxToken(env);
  } catch (e) {
    const msg = (e as Error).message;
    // token endpoint 的失敗要分四類，因為每一類的處置完全不同：
    //   429 / rate limit  → 被限流，憑證沒被驗證過，一分鐘後就會好
    //   unauthorized_client → client_id 存在但憑證被拒。實測（2026-08-25）這個
    //     回應**同時**涵蓋「client secret 設錯」與「基礎會員月點數用盡被停權」
    //     兩種情況：正確 id + 錯 secret、以及正確 id + 正確 secret 但帳號停權，
    //     token endpoint 都回同一個 400 unauthorized_client / Invalid client
    //     credentials，分不出來。所以只能誠實地兩種都講、指向會員中心，
    //     絕不能像舊版一樣一律報成 auth: "failed"（那會害人去重貼 secret，
    //     實際上要做的是等月初重置或升級方案）。
    //   invalid_client → client_id 本身不存在/打錯（實測 wrong id 才會回這個）
    //   其他 → 未知錯誤，維持 auth: "failed"
    const rateLimited = msg.includes("429") || msg.includes("rate limit");
    const rejected = msg.includes("unauthorized_client");
    const unknownClient = msg.includes("invalid_client");
    let tdx: Record<string, unknown>;
    if (rateLimited) {
      tdx = {
        configured: true,
        auth: "unverified",
        reason: "rate_limited",
        // ⚠️ 舊版這裡寫「憑證本身可能是好的」。2026-11-15 實測推翻：金鑰因
        // **點數用盡被停權**期間，token endpoint 連續 12 小時每小時都回
        // 429 `{"message":"API rate limit exceeded"}`（前一天同一個狀態回的是
        // 400 unauthorized_client）。所以持續的 429 跟瞬時的每分鐘限流
        // **在單一回應裡分不出來**，而兩者的處置完全不同：一個等幾十秒，
        // 一個要等月初或升級方案。不能挑一個講死（PRINCIPLES #33）。
        note:
          "TDX 回 429，憑證未能驗證。此回應無法區分兩種情況：" +
          "(1) 瞬時限流（每分鐘 5 次），等幾十秒即可；" +
          "(2) 基礎會員每月虛擬點數用盡、金鑰被停權 —— 實測停權期間也會回 429，" +
          "而且會持續好幾小時。若反覆出現，請到 TDX 會員中心的點數用量確認。",
        error: msg,
      };
    } else if (rejected) {
      tdx = {
        configured: true,
        auth: "rejected",
        reason: "credentials_rejected",
        note:
          "TDX 以 unauthorized_client 拒發 token。此回應無法區分兩種情況：" +
          "(1) client secret 設錯；(2) 基礎會員每月虛擬點數（3 點/月）用盡、" +
          "金鑰被停權（月初重置）。請到 TDX 會員中心的點數用量確認是哪一種。",
        error: msg,
      };
    } else if (unknownClient) {
      tdx = {
        configured: true,
        auth: "failed",
        reason: "unknown_client",
        note: "TDX 回 invalid_client，通常代表 client_id 不存在或設錯。",
        error: msg,
      };
    } else {
      tdx = { configured: true, auth: "failed", error: msg };
    }
    return json(
      {
        ok: false,
        source: "tdx",
        tdx,
        rateLimit: rateLimitInfo(),
        timestamp,
      },
      origin,
      env,
      { status: 503 },
    );
  }

  return json(
    {
      ok: true,
      source: "tdx",
      tdx: { configured: true, auth: "ok" },
      // 順便曝露額度狀態，線上排查 429 時很有用
      rateLimit: rateLimitInfo(),
      timestamp,
    },
    origin,
    env,
  );
}

// ──────────────────────────────────────────────────
// Cron — 預熱靜態快取
//
// 為什麼要預熱：靜態資料的 KV TTL 是 24h，但如果沒人在 TTL 到期後馬上來訪，
// 第一個倒楣的使用者就要等 TDX 回應（整城市 $top=9999，實測約 5 秒）。
// 預熱讓 KV 永遠是熱的，使用者不會踩到冷啟動。
//
// 涵蓋範圍：citiesNear() 實際會回傳的全部 17 個縣市，不是只有 6 都。
//
// 排程是每小時一班、每班 3 個城市（9 個 TDX request）。
// 為什麼這麼碎：TDX 個人會員每分鐘只有 5 次額度（實測，不是註解裡原本寫的
// 每小時 50 次），而且 warmCityStatic 會主動讓路給使用者的即時查詢，所以
// 一班 9 個 request 大約要跑 3 分鐘。一次熱完 17 個要十幾分鐘，超過
// Cloudflare scheduled worker 執行時間上限的風險太高。
//
// 24 小時內每個城市會被輪到約 4 次，TTL 是 24h，餘裕充足。
// ──────────────────────────────────────────────────
async function warmCities(env: Env, scheduledTimeMs: number): Promise<void> {
  if (!hasTdxCredentials(env)) {
    console.log("[cron] 無 TDX 憑證（mock 模式），略過預熱");
    return;
  }
  if (!env.CACHE) {
    console.warn(
      "[cron] 未綁定 KV — 預熱只會寫進這個 isolate 的記憶體，對線上請求無效。" +
        "請確認 wrangler.toml 的 [[kv_namespaces]] 已設定。",
    );
  }

  // 編排、截止時間與逐項回報都在 tdx-endpoints.ts 的 warmScheduledCities 裡，
  // 這裡只負責前置檢查。那是 TDX 領域邏輯不是 HTTP 路由，放那裡也才測得到。
  await warmScheduledCities(env, scheduledTimeMs);
}

// ──────────────────────────────────────────────────
// Router
// ──────────────────────────────────────────────────
export default {
  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(warmCities(env, event.scheduledTime));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return handlePreflight(origin, env.ALLOWED_ORIGINS);
    }
    if (request.method !== "GET") {
      return errorJson("method not allowed", 405, origin, env);
    }

    if (!(await rateLimitOk(request, env))) {
      return json(
        { error: "rate limited", retryAfterSec: 60 },
        origin,
        env,
        { status: 429, headers: { "Retry-After": "60" } },
      );
    }

    const p = url.pathname;

    if (p === "/commuter-api/health") return await handleHealth(origin, env);
    if (p === "/commuter-api/nearby") return handleNearby(url, origin, env);
    if (p === "/commuter-api/search") return handleSearch(url, origin, env);
    if (p === "/commuter-api/eta") return handleETA(url, origin, env);

    const stopMatch = p.match(/^\/commuter-api\/stop\/([^/]+)$/);
    if (stopMatch?.[1]) {
      return handleStopDetail(decodeURIComponent(stopMatch[1]), origin, env);
    }

    return errorJson("not found", 404, origin, env);
  },
} satisfies ExportedHandler<Env>;

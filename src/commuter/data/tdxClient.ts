/**
 * tdxClient — 前端打 Commuter API Worker 的封裝。
 *
 * 前端絕不直接打 TDX（secret 只能存在 Worker 環境）。所有流量都走 /commuter-api/*，
 * 由 Cloudflare Worker 代理 + cache。
 *
 * dev：Vite proxy /commuter-api → http://127.0.0.1:8787
 * prod：部署到同網域 /commuter-api 路由，或設 VITE_COMMUTER_API_BASE
 *
 * 錯誤分類：
 *   NetworkError：連不到 Worker（Vite proxy 失敗 / Worker 沒開 / 沒網路）
 *   ApiError：Worker 有回應但狀態碼異常（4xx / 5xx）
 *   若是 500 + 非 JSON 回應（Vite proxy error HTML），判成 NetworkError。
 */

import type {
  BusStopDetail,
  ETAResponse,
  NearbyResponse,
  SearchResponse,
} from "../types";

const API_BASE =
  (import.meta.env.VITE_COMMUTER_API_BASE as string | undefined) ?? "/commuter-api";

/** 連不到後端（Worker 沒開 / Vite proxy 失敗 / 離線） */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** Worker 有回但狀態碼異常 */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { signal });
  } catch (err) {
    // fetch 本身失敗（TypeError: Failed to fetch / AbortError / 網路中斷）
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new NetworkError(`無法連線到後端：${msg}`);
  }

  if (!res.ok) {
    // 試著解析 JSON error 訊息；若失敗表示是 proxy/基礎設施錯誤（HTML 回應）
    let jsonError: string | null = null;
    try {
      const body = (await res.json()) as { error?: string };
      if (typeof body.error === "string") jsonError = body.error;
    } catch {
      // body 不是 JSON
    }

    // 5xx 且沒有 JSON error body → 通常是 Vite proxy 連不到 Worker（ECONNREFUSED 被包成 500）
    if (res.status >= 500 && jsonError === null) {
      throw new NetworkError(
        "Worker 沒有回應。請確認 `npm run dev:all` 同時啟動了 Vite 和 Worker。",
      );
    }

    throw new ApiError(res.status, jsonError ?? `HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

/** 附近站點（以 lat/lon 為中心，半徑公尺） */
export function searchNearbyStops(
  lat: number,
  lon: number,
  radiusM: number,
  signal?: AbortSignal,
): Promise<NearbyResponse> {
  const p = new URLSearchParams({ lat: String(lat), lon: String(lon), radius: String(radiusM) });
  return fetchJson<NearbyResponse>(`/nearby?${p}`, signal);
}

/** 站點關鍵字搜尋 */
export function searchStops(q: string, signal?: AbortSignal): Promise<SearchResponse> {
  const p = new URLSearchParams({ q });
  return fetchJson<SearchResponse>(`/search?${p}`, signal);
}

/** 單站即時 ETA */
export function getETAForStop(stopId: string, signal?: AbortSignal): Promise<ETAResponse> {
  const p = new URLSearchParams({ stop_id: stopId });
  return fetchJson<ETAResponse>(`/eta?${p}`, signal);
}

/** 單站詳情 */
export function getStopDetail(stopId: string, signal?: AbortSignal): Promise<BusStopDetail> {
  return fetchJson<BusStopDetail>(`/stop/${encodeURIComponent(stopId)}`, signal);
}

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

import type { BusStop, BusStopDetail, Env, StopETA } from "./types";
import {
  MOCK_STOPS,
  MOCK_ROUTES_AT_STOP,
  haversineMeters,
  mockETAForStop,
} from "./mock-data";
import { hasTdxCredentials } from "./tdx-client";
import {
  searchNearbyStops,
  searchStopsByName,
  getStopDetail as tdxGetStopDetail,
  getStopETA,
} from "./tdx-endpoints";
import { corsHeaders, handlePreflight } from "./cors";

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
    const stops: BusStop[] = hasTdxCredentials(env)
      ? await searchNearbyStops(env, lat, lon, radiusM)
      : MOCK_STOPS.map((s) => ({
          ...s,
          distanceM: haversineMeters(lat, lon, s.lat, s.lon),
        }))
          .filter((s) => s.distanceM! <= radiusM)
          .sort((a, b) => a.distanceM! - b.distanceM!);

    return json({ stops, query: { lat, lon, radiusM } }, origin, env);
  } catch (e) {
    const msg = (e as Error).message;
    console.error("[nearby] fail:", msg);
    return errorJson(`upstream error: ${msg}`, 502, origin, env);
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
    let stops: BusStop[];
    if (hasTdxCredentials(env)) {
      stops = await searchStopsByName(env, q);
    } else {
      const qLower = q.toLowerCase();
      stops = MOCK_STOPS.filter(
        (s) =>
          s.stopNameZh.includes(q) ||
          s.stopNameEn.toLowerCase().includes(qLower),
      ).slice(0, 20);
    }
    return json({ stops }, origin, env);
  } catch (e) {
    const msg = (e as Error).message;
    console.error("[search] fail:", msg);
    return errorJson(`upstream error: ${msg}`, 502, origin, env);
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
    const etas: StopETA[] = hasTdxCredentials(env)
      ? await getStopETA(env, stopId)
      : mockETAForStop(stopId);
    const fetchedAt = new Date().toISOString();
    return json({ stopId, fetchedAt, etas }, origin, env);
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
function handleHealth(origin: string | null, env: Env): Response {
  return json(
    {
      ok: true,
      source: hasTdxCredentials(env) ? "tdx" : "mock",
      mockStopsCount: MOCK_STOPS.length,
      timestamp: new Date().toISOString(),
    },
    origin,
    env,
  );
}

// ──────────────────────────────────────────────────
// Router
// ──────────────────────────────────────────────────
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return handlePreflight(origin, env.ALLOWED_ORIGINS);
    }
    if (request.method !== "GET") {
      return errorJson("method not allowed", 405, origin, env);
    }

    const p = url.pathname;

    if (p === "/commuter-api/health") return handleHealth(origin, env);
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

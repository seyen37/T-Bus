/**
 * tdx-endpoints — 把原始 TDX API 包成我們 Worker 對外的高階函式。
 *
 * 提供：
 *   - searchNearbyStops(lat, lon, radius)  → spatial query，跨縣市
 *   - searchStopsByName(q)                  → fan-out 6 大都市並行搜尋
 *   - getStopDetail(stopUID)                → 單站 + 該站所有路線
 *   - getStopETA(stopUID)                   → 單站即時到站
 *
 * TDX StopUID 格式：`{CityCode}{id}`，例如 `TPE5800`。由前綴推 city，
 * ETA / detail 需要 city 才能組出 TDX 路徑。
 */

import type { Env, BusStop, BusStopDetail, StopETA, StopRoute, ETAStatus } from "./types";
import { tdxFetchCached } from "./tdx-client";

/** Cache TTLs — TDX 個人會員 quota 緊(50/hr),極積快取 */
const TTL_CITY_STOPS = 86400;          // 1 day: 整城市站點列表(核心優化)
const TTL_STATIC_ROUTES = 86400;       // 1 day: 路線結構
const TTL_ETA = 15;                    // 15 sec: 即時到站(搭配前端 10 秒 poll + 5s buffer)

// ──────────────────────────────────────────────────
// City code mapping
// TDX StopUID prefix (3 letters) → TDX API path city name (English)
// ──────────────────────────────────────────────────
const CITY_CODE_TO_PATH: Record<string, string> = {
  TPE: "Taipei",
  NWT: "NewTaipei",
  TAO: "Taoyuan",
  TYC: "Taoyuan", // 有些舊 prefix
  TXG: "Taichung",
  TNN: "Tainan",
  KHH: "Kaohsiung",
  KEE: "Keelung",
  HSZ: "Hsinchu",
  HSQ: "HsinchuCounty",
  MIA: "MiaoliCounty",
  CHA: "ChanghuaCounty",
  NAN: "NantouCounty",
  YUN: "YunlinCounty",
  CYQ: "ChiayiCounty",
  CYI: "Chiayi",
  PIF: "PingtungCounty",
  ILA: "YilanCounty",
  HUA: "HualienCounty",
  TTT: "TaitungCounty",
  PEN: "PenghuCounty",
  KIN: "KinmenCounty",
  LIE: "LienchiangCounty",
};

/** Search fan-out 目標城市（6 直轄市 — 涵蓋 ~85% 人口） */
const MAJOR_CITIES = [
  "Taipei",
  "NewTaipei",
  "Taoyuan",
  "Taichung",
  "Tainan",
  "Kaohsiung",
];

/**
 * 依座標粗估使用者所在區域，回傳該「區域內 + 相鄰」的城市清單。
 *
 * 目的：TDX 個人會員 rate limit 嚴，不能每次都 fan-out 全 6 都市。
 * 用簡單 bbox 判斷縣市區，最多查 2-3 個城市足夠覆蓋附近站點。
 */
function citiesNear(lat: number, lon: number): string[] {
  // 北北桃
  if (lat >= 24.6 && lat <= 25.4 && lon >= 121.1 && lon <= 122.1) {
    return ["Taipei", "NewTaipei", "Taoyuan"];
  }
  // 新竹苗栗
  if (lat >= 24.3 && lat <= 24.9 && lon >= 120.5 && lon <= 121.3) {
    return ["Hsinchu", "HsinchuCounty", "MiaoliCounty"];
  }
  // 台中彰化南投
  if (lat >= 23.7 && lat <= 24.5 && lon >= 120.2 && lon <= 121.3) {
    return ["Taichung", "ChanghuaCounty", "NantouCounty"];
  }
  // 雲嘉南
  if (lat >= 23.0 && lat <= 23.8 && lon >= 120.0 && lon <= 120.7) {
    return ["Tainan", "ChiayiCounty", "YunlinCounty"];
  }
  // 高屏
  if (lat >= 22.2 && lat <= 23.1 && lon >= 120.1 && lon <= 120.9) {
    return ["Kaohsiung", "PingtungCounty"];
  }
  // 宜蘭
  if (lat >= 24.2 && lat <= 24.9 && lon >= 121.4 && lon <= 122.1) {
    return ["YilanCounty", "NewTaipei"];
  }
  // 花蓮
  if (lat >= 23.1 && lat <= 24.4 && lon >= 121.2 && lon <= 121.8) {
    return ["HualienCounty"];
  }
  // 台東
  if (lat >= 22.0 && lat <= 23.2 && lon >= 120.7 && lon <= 121.4) {
    return ["TaitungCounty"];
  }
  // 無法確定 — fallback 雙北（台灣最密集，覆蓋率最高）
  return ["Taipei", "NewTaipei"];
}

function parseStopUID(uid: string): { cityCode: string; cityPath: string | null } {
  const match = uid.match(/^([A-Z]{3})/);
  if (!match) return { cityCode: "", cityPath: null };
  const code = match[1]!;
  return { cityCode: code, cityPath: CITY_CODE_TO_PATH[code] ?? null };
}

// ──────────────────────────────────────────────────
// TDX raw types（只取我們用的欄位）
// ──────────────────────────────────────────────────
interface TdxStopRaw {
  StopUID: string;
  StopID: string;
  StopName: { Zh_tw?: string; En?: string };
  StopPosition: { PositionLon: number; PositionLat: number };
  LocationCity?: string;
  LocationCityCode?: string;
  LocationTown?: string;
  Bearing?: string;
  StopAddress?: string;
  // NearBy 有額外欄位
  Distance?: number;
}

interface TdxRouteAtStop {
  RouteUID?: string;
  RouteID?: string;
  RouteName?: { Zh_tw?: string };
  Direction?: 0 | 1;
  DestinationStopName?: { Zh_tw?: string };
  // 某些 endpoint 用不同欄位名
  DepartureStopNameZh?: string;
  DestinationStopNameZh?: string;
}

interface TdxEtaRaw {
  PlateNumb?: string;
  StopUID?: string;
  StopID?: string;
  RouteUID?: string;
  RouteID?: string;
  RouteName?: { Zh_tw?: string };
  Direction?: 0 | 1;
  EstimateTime?: number; // seconds
  StopStatus?: number;
  // TDX 有時把目的地塞在 DestinationStopNameZh，有時在 RouteName/DestinationStopName
  DestinationStopNameZh?: string;
}

interface TdxStopOfRouteRaw {
  RouteUID?: string;
  RouteID?: string;
  RouteName?: { Zh_tw?: string };
  Direction?: 0 | 1;
  DepartureStopNameZh?: string;
  DestinationStopNameZh?: string;
  Stops?: Array<{ StopUID?: string; StopName?: { Zh_tw?: string } }>;
}

// ──────────────────────────────────────────────────
// Transforms
// ──────────────────────────────────────────────────
function toBusStop(raw: TdxStopRaw): BusStop {
  return {
    stopId: raw.StopUID,
    stopNameZh: raw.StopName?.Zh_tw ?? "",
    stopNameEn: raw.StopName?.En ?? "",
    city: raw.LocationCity ?? "",
    lat: raw.StopPosition.PositionLat,
    lon: raw.StopPosition.PositionLon,
    ...(raw.LocationTown ? { town: raw.LocationTown } : {}),
    ...(raw.Bearing ? { bearing: raw.Bearing } : {}),
    ...(raw.StopAddress ? { address: raw.StopAddress } : {}),
    ...(typeof raw.Distance === "number" ? { distanceM: raw.Distance } : {}),
  };
}

function deriveStatus(eta: TdxEtaRaw): ETAStatus {
  // StopStatus 定義（TDX 文件）：
  //   0 = 正常
  //   1 = 尚未發車
  //   2 = 交管不停靠
  //   3 = 末班車已過
  //   4 = 今日未營運
  //   5+ = 其他
  if (
    eta.StopStatus === 1 ||
    eta.StopStatus === 2 ||
    eta.StopStatus === 4
  ) {
    return "no_service";
  }
  if (eta.StopStatus === 3) return "last_trip";
  if (typeof eta.EstimateTime !== "number") return "no_service";
  if (eta.EstimateTime <= 60) return "arriving";
  if (eta.EstimateTime <= 180) return "approaching";
  return "normal";
}

function toStopETA(eta: TdxEtaRaw): StopETA | null {
  const routeId = eta.RouteUID ?? eta.RouteID ?? "";
  const routeNameZh = eta.RouteName?.Zh_tw ?? "";
  if (!routeId || !routeNameZh) return null;
  return {
    routeId,
    routeNameZh,
    direction: (eta.Direction === 0 || eta.Direction === 1 ? eta.Direction : 0) as 0 | 1,
    destination: eta.DestinationStopNameZh ?? "",
    etaSeconds:
      typeof eta.EstimateTime === "number" ? eta.EstimateTime : null,
    plateNumber: eta.PlateNumb,
    status: deriveStatus(eta),
  };
}

function toStopRoute(r: TdxRouteAtStop): StopRoute | null {
  const routeId = r.RouteUID ?? r.RouteID ?? "";
  const routeNameZh = r.RouteName?.Zh_tw ?? "";
  if (!routeId || !routeNameZh) return null;
  return {
    routeId,
    routeNameZh,
    direction: (r.Direction === 0 || r.Direction === 1 ? r.Direction : 0) as 0 | 1,
    destination:
      r.DestinationStopName?.Zh_tw ??
      r.DestinationStopNameZh ??
      "",
  };
}

// ──────────────────────────────────────────────────
// High-level endpoints
// ──────────────────────────────────────────────────

/**
 * 附近站點（radius 單位：公尺；跨縣市）
 *
 * 實作策略：TDX 的 /NearBy 全站 endpoint 在 v2 已 404，改用「對鄰近幾個城市
 *   發 bounding box 查詢 + client-side haversine 距離篩選」。
 *
 * - bbox 由 lat/lon ± (radius/111320) 估算（1° 緯度 ≈ 111.32 km）
 * - fan-out 到 MAJOR_CITIES（6 直轄市）並行抓，多數查不到也只 return []
 * - 回傳做距離 sort + top 30 截斷
 */
/**
 * 取得整個城市的全部公車站點（cached 24h）。
 *
 * 這是核心優化：TDX 個人會員 50 req/hr 太緊，不能每次 nearby/search 都打
 * TDX。改為第一次使用某城市時，一次抓該城市所有站點（單次 call），之後
 * 24h 內所有 nearby/search 全走 Worker 記憶體，0 TDX call。
 *
 * 雙北合計 ~15,000 站，每站 ~400 bytes JSON → 6 MB，Worker 記憶體可容。
 */
async function getCityStops(env: Env, cityPath: string): Promise<TdxStopRaw[]> {
  const path = `/v2/Bus/Stop/City/${cityPath}?$top=9999&$format=JSON`;
  return await tdxFetchCached<TdxStopRaw[]>(env, path, TTL_CITY_STOPS);
}

/**
 * 取得整個城市的「每條路線 → 站點清單」並反轉成「StopUID → 路線陣列」索引。
 * cached 24h。索引建好後塞記憶體，nearby / search 的結果可直接帶 routes 欄位回前端。
 */
async function getStopToRoutesIndex(
  env: Env,
  cityPath: string,
): Promise<Map<string, StopRoute[]>> {
  const path = `/v2/Bus/StopOfRoute/City/${cityPath}?$top=9999&$format=JSON`;
  const data = await tdxFetchCached<TdxStopOfRouteRaw[]>(
    env,
    path,
    TTL_STATIC_ROUTES,
  );
  const index = new Map<string, StopRoute[]>();
  for (const r of data) {
    const stopRoute = toStopRoute({
      RouteUID: r.RouteUID,
      RouteID: r.RouteID,
      RouteName: r.RouteName,
      Direction: r.Direction,
      DestinationStopNameZh: r.DestinationStopNameZh,
    });
    if (!stopRoute) continue;
    for (const s of r.Stops ?? []) {
      if (!s.StopUID) continue;
      const arr = index.get(s.StopUID);
      if (arr) arr.push(stopRoute);
      else index.set(s.StopUID, [stopRoute]);
    }
  }
  return index;
}

/**
 * 批次查多個 StopUID 的 ETA（用 OData or 串接）。回傳以 StopUID 為 key 的索引。
 * cached 15s（TDX 資料本身 20s 刷新）。URL filter 可到 ~400 站，本列表上限 30 站綽綽有餘。
 */
async function getStopETAsBatch(
  env: Env,
  cityPath: string,
  stopUIDs: string[],
): Promise<Map<string, StopETA[]>> {
  if (stopUIDs.length === 0) return new Map();
  // sort 以提升 cache 命中率（相同集合 → 相同 key）
  const sorted = [...stopUIDs].sort();
  const filter = sorted
    .map((uid) => `StopUID eq '${uid}'`)
    .join(" or ");
  const path =
    `/v2/Bus/EstimatedTimeOfArrival/City/${cityPath}` +
    `?$filter=${encodeURIComponent(filter)}&$top=500&$format=JSON`;

  const data = await tdxFetchCached<TdxEtaRaw[]>(env, path, TTL_ETA);
  const byStop = new Map<string, StopETA[]>();
  for (const raw of data) {
    if (!raw.StopUID) continue;
    const eta = toStopETA(raw);
    if (!eta) continue;
    const arr = byStop.get(raw.StopUID);
    if (arr) arr.push(eta);
    else byStop.set(raw.StopUID, [eta]);
  }
  // 同一站內按 etaSeconds 排序（null 放最後）
  for (const arr of byStop.values()) {
    arr.sort((a, b) => {
      if (a.etaSeconds === null) return 1;
      if (b.etaSeconds === null) return -1;
      return a.etaSeconds - b.etaSeconds;
    });
  }
  return byStop;
}

/**
 * 把 BusStop 陣列批次補上 routes + nextETAs（按 city grouping 發 TDX batch）。
 * - routes: 24h cache → 絕大多數 call 0 成本
 * - ETAs: 15s cache per city+stopSet → 有 burst 時 share
 */
async function decorateWithRoutesAndETAs(
  env: Env,
  stops: BusStop[],
): Promise<BusStop[]> {
  if (stops.length === 0) return stops;

  // 1) 按 StopUID 前綴分城市
  const byCity = new Map<string, string[]>();
  for (const s of stops) {
    const { cityPath } = parseStopUID(s.stopId);
    if (!cityPath) continue;
    const arr = byCity.get(cityPath);
    if (arr) arr.push(s.stopId);
    else byCity.set(cityPath, [s.stopId]);
  }

  // 2) 並行抓 routes index + ETAs batch per city
  const citiesInvolved = Array.from(byCity.keys());
  const [routeIndexes, etaBatches] = await Promise.all([
    Promise.all(
      citiesInvolved.map((c) =>
        getStopToRoutesIndex(env, c).catch((e) => {
          console.error(`[routes index] ${c} failed:`, (e as Error).message);
          return new Map<string, StopRoute[]>();
        }),
      ),
    ),
    Promise.all(
      citiesInvolved.map((c) =>
        getStopETAsBatch(env, c, byCity.get(c)!).catch((e) => {
          console.error(`[eta batch] ${c} failed:`, (e as Error).message);
          return new Map<string, StopETA[]>();
        }),
      ),
    ),
  ]);

  // 3) merge 所有城市索引成單一 map
  const routeMap = new Map<string, StopRoute[]>();
  for (const idx of routeIndexes) {
    for (const [k, v] of idx) routeMap.set(k, v);
  }
  const etaMap = new Map<string, StopETA[]>();
  for (const idx of etaBatches) {
    for (const [k, v] of idx) etaMap.set(k, v);
  }

  // 4) 為每個 stop 補 routes + nextETAs
  return stops.map((s) => ({
    ...s,
    routes: routeMap.get(s.stopId) ?? [],
    nextETAs: etaMap.get(s.stopId) ?? [],
  }));
}

/**
 * 附近站點（radius 單位：公尺；跨縣市）
 *
 * 策略：
 *   1. 依 lat/lon 決定應查哪些城市（citiesNear）
 *   2. 各城市呼叫 getCityStops（首次 1 call，後續 24h cache hit）
 *   3. 在 Worker 記憶體裡用 haversine 篩距離 + 排序
 *
 * 同區域第二次以上的 nearby 請求：**0 TDX call**。
 */
export async function searchNearbyStops(
  env: Env,
  lat: number,
  lon: number,
  radiusM: number,
): Promise<BusStop[]> {
  const targetCities = citiesNear(lat, lon);

  const cityResults = await Promise.all(
    targetCities.map(async (city) => {
      try {
        return await getCityStops(env, city);
      } catch (e) {
        console.error(`[tdx nearby] ${city} failed:`, (e as Error).message);
        return [];
      }
    }),
  );

  // 展平 + 去重（StopUID） + 用 haversine 精算距離 + 過濾在 radius 內
  const seen = new Set<string>();
  const withDistance: BusStop[] = [];
  for (const raw of cityResults.flat()) {
    if (seen.has(raw.StopUID)) continue;
    seen.add(raw.StopUID);
    const dist = haversineMeters(
      lat,
      lon,
      raw.StopPosition.PositionLat,
      raw.StopPosition.PositionLon,
    );
    if (dist > radiusM) continue;
    withDistance.push({ ...toBusStop(raw), distanceM: Math.round(dist) });
  }

  withDistance.sort((a, b) => (a.distanceM ?? 0) - (b.distanceM ?? 0));
  // 只取最近 20 站（ETA batch 太多 TDX URL 會超長），並一次補上 routes + nextETAs
  const top = withDistance.slice(0, 20);
  return await decorateWithRoutesAndETAs(env, top);
}

/** Haversine 距離（公尺），和 mock-data.ts 共用概念但 tdx-endpoints 自含一份避免循環依賴 */
function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * 依名稱搜尋 — 也走 city-stops cache，記憶體 substring 比對，0 TDX call（cached 後）
 */
export async function searchStopsByName(env: Env, q: string): Promise<BusStop[]> {
  const cityResults = await Promise.all(
    MAJOR_CITIES.map(async (city) => {
      try {
        return await getCityStops(env, city);
      } catch (e) {
        console.error(`[tdx search] ${city} failed:`, (e as Error).message);
        return [];
      }
    }),
  );

  const seen = new Set<string>();
  const matches: BusStop[] = [];
  const qLower = q.toLowerCase();
  for (const raw of cityResults.flat()) {
    if (seen.has(raw.StopUID)) continue;
    const nameZh = raw.StopName?.Zh_tw ?? "";
    const nameEn = raw.StopName?.En ?? "";
    if (!nameZh.includes(q) && !nameEn.toLowerCase().includes(qLower)) continue;
    seen.add(raw.StopUID);
    matches.push(toBusStop(raw));
    if (matches.length >= 20) break;
  }
  return await decorateWithRoutesAndETAs(env, matches);
}

/** 單站詳情（含所有經過此站的路線） */
export async function getStopDetail(
  env: Env,
  stopUID: string,
): Promise<BusStopDetail | null> {
  const { cityPath } = parseStopUID(stopUID);
  if (!cityPath) return null;

  // 從 city-stops cache 找（不再額外打 TDX）
  const cityStops = await getCityStops(env, cityPath);
  const raw = cityStops.find((s) => s.StopUID === stopUID);
  if (!raw) return null;
  const base = toBusStop(raw);

  // 查此站經過的路線（用 StopOfRoute）
  let routes: StopRoute[] = [];
  try {
    const routesPath =
      `/v2/Bus/StopOfRoute/City/${cityPath}?$filter=${encodeURIComponent(
        `Stops/any(s: s/StopUID eq '${stopUID}')`,
      )}&$top=30&$format=JSON`;
    type RouteGroup = {
      RouteUID?: string;
      RouteID?: string;
      RouteName?: { Zh_tw?: string };
      Direction?: 0 | 1;
      Stops?: Array<{ StopUID?: string; StopName?: { Zh_tw?: string } }>;
    };
    const data = await tdxFetchCached<RouteGroup[]>(
      env,
      routesPath,
      TTL_STATIC_ROUTES,
    );
    routes = data
      .map((r) => toStopRoute(r))
      .filter((r): r is StopRoute => r !== null);
  } catch (e) {
    console.error("[tdx stopDetail routes] failed:", (e as Error).message);
  }

  return { ...base, routes };
}

/** 單站即時到站 */
export async function getStopETA(
  env: Env,
  stopUID: string,
): Promise<StopETA[]> {
  const { cityPath } = parseStopUID(stopUID);
  if (!cityPath) return [];

  const filter = encodeURIComponent(`StopUID eq '${stopUID}'`);
  const path =
    `/v2/Bus/EstimatedTimeOfArrival/City/${cityPath}?$filter=${filter}` +
    `&$top=40&$format=JSON`;
  const data = await tdxFetchCached<TdxEtaRaw[]>(env, path, TTL_ETA);
  return data
    .map(toStopETA)
    .filter((x): x is StopETA => x !== null);
}

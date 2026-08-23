/**
 * mergeStops — 把同一根實體招牌的多個 StopUID 合併成一張卡片。
 *
 * 為什麼需要：
 *   TDX 經常對「同一站牌」產生多個 StopUID（不同路線有時掛不同 UID），
 *   造成附近列表裡出現多筆「福林橋 往南 中山北路五段647號」完全重複的卡片。
 *
 * 分組鍵：
 *   key = stopNameZh | bearing | (address ?? coordsRounded)
 *
 *   - 有 address 用 address（最穩定、不受座標雜訊影響）
 *   - 無 address 用 4 位小數的 lat/lon（約 11m 網格），避免 floating-point 雜訊
 *   - 不同方向（bearing）永遠不合併 — 「往南」和「往北」是不同站牌
 *   - 不同名稱永遠不合併
 *
 * 合併規則：
 *   - primary（代表站）= distanceM 最小那個
 *   - distanceM = Math.min(所有)
 *   - routes = dedupe by `${routeId}|${direction}`
 *   - nextETAs = dedupe by `${routeId}|${direction}`，同鍵保留 etaSeconds 最小
 *   - 最終 nextETAs 按 etaSeconds ascending 排序（null 放最後）
 *
 * primary.stopId 作為 Link / favorite 的目標。
 */
import type { BusStop, StopETA, StopRoute } from "../types";

function coordKey(lat: number, lon: number): string {
  // 4 位小數 ≈ 11m 網格，足以合併 TDX 同招牌的微小座標差異
  return `${lat.toFixed(4)}|${lon.toFixed(4)}`;
}

function physicalGroupKey(s: BusStop): string {
  const name = s.stopNameZh ?? "";
  const bearing = (s.bearing ?? "").trim();
  const locus = s.address?.trim() || coordKey(s.lat, s.lon);
  return `${name}|${bearing}|${locus}`;
}

function pickPrimary(arr: BusStop[]): BusStop {
  return arr.reduce((best, cur) => {
    const bestD = best.distanceM ?? Number.POSITIVE_INFINITY;
    const curD = cur.distanceM ?? Number.POSITIVE_INFINITY;
    return curD < bestD ? cur : best;
  });
}

function mergeRoutes(arr: BusStop[]): StopRoute[] {
  const map = new Map<string, StopRoute>();
  for (const s of arr) {
    for (const r of s.routes ?? []) {
      const k = `${r.routeId}|${r.direction}`;
      if (!map.has(k)) map.set(k, r);
    }
  }
  return Array.from(map.values());
}

function mergeETAs(arr: BusStop[]): StopETA[] {
  const map = new Map<string, StopETA>();
  for (const s of arr) {
    for (const e of s.nextETAs ?? []) {
      const k = `${e.routeId}|${e.direction}`;
      const prev = map.get(k);
      if (!prev) {
        map.set(k, e);
        continue;
      }
      // 同路線同方向：保留較快到站那筆（no_service / null 視為最大）
      const prevSec = prev.etaSeconds ?? Number.POSITIVE_INFINITY;
      const curSec = e.etaSeconds ?? Number.POSITIVE_INFINITY;
      if (curSec < prevSec) map.set(k, e);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const as = a.etaSeconds ?? Number.POSITIVE_INFINITY;
    const bs = b.etaSeconds ?? Number.POSITIVE_INFINITY;
    return as - bs;
  });
}

/**
 * 把 stops 中屬於同一根實體招牌（同名 + 同向 + 同址/座標）的多筆 StopUID 合併。
 * 最終排序保持距離升序。
 *
 * 注意：這裡刻意沒有「單筆就直接 pass-through」的捷徑。
 * 原本有那條捷徑，結果是孤立站牌會跳過 mergeRoutes / mergeETAs，
 * 同一條路線重複出現時就直接顯示重複的 badge。單筆也要走去重。
 */
export function mergeSamePhysicalStops(stops: BusStop[]): BusStop[] {
  if (stops.length === 0) return stops;

  const groups = new Map<string, BusStop[]>();
  for (const s of stops) {
    const k = physicalGroupKey(s);
    const arr = groups.get(k);
    if (arr) arr.push(s);
    else groups.set(k, [s]);
  }

  const result: BusStop[] = [];
  for (const arr of groups.values()) {
    const primary = pickPrimary(arr);
    const minDistance = arr.reduce(
      (m, s) => Math.min(m, s.distanceM ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    result.push({
      ...primary,
      ...(Number.isFinite(minDistance) ? { distanceM: minDistance } : {}),
      routes: mergeRoutes(arr),
      nextETAs: mergeETAs(arr),
    });
  }

  return result.sort(
    (a, b) =>
      (a.distanceM ?? Number.POSITIVE_INFINITY) -
      (b.distanceM ?? Number.POSITIVE_INFINITY),
  );
}

/**
 * 通勤模式共用型別。
 *
 * ⚠️ 保持與 cloudflare-worker/src/types.ts 一致。
 *    TDX 真接上後若欄位調整，兩邊要同步更新。
 */

export interface BusStop {
  stopId: string;
  stopNameZh: string;
  stopNameEn: string;
  city: string;
  lat: number;
  lon: number;
  /** 行政區（鄉鎮市區） */
  town?: string;
  /** TDX Bearing（方位 E/W/S/N/NE/SW/…），同名站用它分辨方向 */
  bearing?: string;
  /** TDX StopAddress 完整地址 */
  address?: string;
  /** searchNearbyStops 才有 */
  distanceM?: number;
  /** 此站經過的所有路線（nearby / search 會帶上） */
  routes?: StopRoute[];
  /** 此站近期 ETA（nearby / search 會帶上，cached 15s） */
  nextETAs?: StopETA[];
}

export interface StopRoute {
  routeId: string;
  routeNameZh: string;
  direction: 0 | 1;
  destination: string;
}

export type ETAStatus =
  | "arriving"
  | "approaching"
  | "normal"
  | "last_trip"
  | "no_service";

export interface StopETA extends StopRoute {
  etaSeconds: number | null;
  plateNumber?: string;
  status: ETAStatus;
}

export interface BusStopDetail extends BusStop {
  routes: StopRoute[];
}

export interface ETAResponse {
  stopId: string;
  fetchedAt: string;
  etas: StopETA[];
}

export interface NearbyResponse {
  stops: BusStop[];
  query: { lat: number; lon: number; radiusM: number };
}

export interface SearchResponse {
  stops: BusStop[];
}

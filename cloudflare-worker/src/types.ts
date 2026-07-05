/**
 * 共用型別（Worker + 前端都用同一套契約）
 * 若變更，前端 src/commuter/types.ts 需同步更新。
 */

export interface BusStop {
  stopId: string;
  stopNameZh: string;
  stopNameEn: string;
  city: string;
  lat: number;
  lon: number;
  /** 行政區（鄉鎮市區），同名站多時用來分辨 */
  town?: string;
  /** TDX Bearing 欄位（方位 E/W/S/N/NE/…），車輛進站方向 */
  bearing?: string;
  /** 完整地址（TDX StopAddress，有則帶回） */
  address?: string;
  /** searchNearbyStops 才會有：與查詢座標的距離（公尺） */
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
  | "arriving"     // < 1 分鐘 / 進站中
  | "approaching"  // 1-3 分鐘
  | "normal"       // > 3 分鐘
  | "last_trip"    // 末班車
  | "no_service";  // 未發車 / 已停駛

export interface StopETA extends StopRoute {
  /** 預估到站秒數，null = 未發車 / 已停駛 */
  etaSeconds: number | null;
  /** 車牌號碼（若 TDX 有回） */
  plateNumber?: string;
  status: ETAStatus;
}

export interface BusStopDetail extends BusStop {
  /** 此站經過的所有路線 */
  routes: StopRoute[];
}

export interface Env {
  TDX_CLIENT_ID?: string;
  TDX_CLIENT_SECRET?: string;
  CACHE_TTL_ETA_SECONDS: string;
  CACHE_TTL_STATIC_SECONDS: string;
  ALLOWED_ORIGINS: string;
  // CACHE?: KVNamespace;  // v2 啟用
}

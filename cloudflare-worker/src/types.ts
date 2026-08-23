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
  /**
   * 行政區（鄉鎮市區），同名站多時用來分辨。
   *
   * ⚠️ **TDX 的 `BusStop` 沒有這個欄位**（2026-08-21 用 `$select` 實測，回
   * `No property or field 'LocationTown' exists in type 'BusStop'`）。
   * 也就是說走 TDX 的路徑永遠不會帶 `town`，這個欄位從第一天起就是空的，
   * 只是因為它是 optional，前端看起來像「這一站剛好沒有行政區」。
   * 留著是給 mock 與未來其他資料源用，要真的填它得換資料源。
   */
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
  ALLOWED_ORIGINS: string;
  /**
   * Cloudflare Rate Limiting binding（wrangler.toml 的 [[ratelimits]]）。
   * optional —— 本機測試與未綁定時自動略過，不會壞。
   */
  RATE_LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  /**
   * KV 快取（靜態資料持久化）。
   *
   * 為什麼需要：tdx-client 的記憶體快取是 module-scope Map，只活在單一
   * Cloudflare isolate 內。isolate 會被頻繁回收且多個平行，所以每個冷
   * isolate 首次被打到就要重抓整城市站點（$top=9999）+ StopOfRoute，
   * 這才是 TDX 個人會員額度（每分鐘 5 次）真正的消耗來源。
   *
   * KV 讓靜態快照跨 isolate 共用，24h TTL 才是真的 24h。
   *
   * optional：未綁定時自動退回純記憶體快取（本機 wrangler dev 不設也能跑）。
   */
  CACHE?: KVNamespace;
}

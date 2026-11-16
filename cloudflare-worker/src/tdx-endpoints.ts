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

import type { Env, BusStop, BusStopDetail, StopETA, StopRoute, ETAStatus } from "./types.js";
import {
  getTdxToken,
  tdxFetchCached,
  tdxFetchCachedStaleOk,
  tdxRefreshCached,
  cachedCompute,
  cachedPeek,
  cachePut,
  kvKey,
  refreshCompute,
  type GatedFetch,
} from "./tdx-client.js";

/**
 * Cache TTLs。
 *
 * TDX 個人會員的真實限制是**每分鐘 5 次**（實測 header `x-ratelimit-limit-minute: 5`），
 * 不是先前註解寫的「50 req/hour」。所以要在意的是每分鐘的用量，不是每小時總量。
 *
 * ETA 的 20 秒是這樣算的：一個使用者盯著站牌 = 每分鐘 3 次，佔 5 次額度的 60%，
 * 留 2 次給 cron 預熱與第二個使用者。20 秒也剛好對齊 TDX 自己的資料刷新頻率
 * （約 20 秒），再短只是拿到同一份資料。
 *
 * 前端維持每 10 秒 poll：其中一半會命中 Worker 記憶體快取，不產生 TDX 呼叫。
 */
/**
 * 靜態資料的 TTL = 7 天。
 *
 * ⚠️ **這個數字是額度預算算出來的，不是「一週聽起來剛好」。** 要改它之前先算帳。
 *
 * TDX 免費層 3 點/月 ≈ 400 MB。實測（ADR-027）cron 消耗 85 到 100 MB/日，
 * 當時每個縣市每日被熱 4.2 次，所以**全縣市跑完一輪約 20 到 24 MB**。
 *   400 MB ÷ (20 到 24 MB) = 一個月跑得起 16 到 20 輪 ≈ 每 1.5 到 1.9 天一輪
 * TTL 7 天 → 每月約 4.3 輪 → **86 到 103 MB/月，對 400 MB 有 3.9 到 4.7 倍邊際**。
 *
 * 原本是 24 小時，而那個數字沒有任何推導 —— 只是「一天」。
 * 配上每小時一班的 cron，等於每天抓 4.2 次去維護一份只需要抓 1 次的資料。
 *
 * 代價：站牌與路線最舊 7 天。公車路線的實質變動（新路線、改線）是以週到月
 * 為單位，不是以日。ETA 不受影響，仍是 20 秒。
 *
 * 12/1 金鑰復活後要量真實月消耗回填 ADR-027，再決定要不要調整。
 */
const TTL_CITY_STOPS = 7 * 86400;      // 7 days: 整城市站點列表
const TTL_STATIC_ROUTES = 7 * 86400;   // 7 days: 路線結構
const TTL_ETA = 20;                    // 20 sec: 即時到站，對齊 TDX 刷新頻率
/** cron 預熱時要留給使用者的每分鐘額度 */
const RESERVE_FOR_USERS = 3;

/**
 * 一班預熱的截止時間。
 *
 * 為什麼需要：Cloudflare scheduled worker 的執行時間上限是 15 分鐘，超時是
 * **直接被砍、不留任何訊息** —— log 會停在「本班預熱 N 個縣市」，跟「還在跑」
 * 長得一模一樣，事後完全查不出來發生過什麼事。
 *
 * 正常情況一班 9 到 15 個 request（站牌分頁後大縣市不只一發），每個 60 秒
 * 視窗發 2 次，約 5 到 8 分鐘。但如果同時有使用者在查 ETA（每分鐘吃掉 3 次），
 * 預熱最壞會退化成每分鐘只推進 1 個，那就跑不完。
 *
 * 設 10 分鐘：正常情況綽綽有餘，最壞情況會**主動停下來並明講跳過了誰**，
 * 而不是被無聲砍掉。
 */
export const WARM_DEADLINE_MS = 10 * 60 * 1000;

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

/**
 * Search fan-out 目標城市（6 直轄市 — 涵蓋 ~85% 人口）。
 *
 * ⚠️ 這份清單**不要**跟著預熱清單一起擴大。`searchStopsByName` 會把清單裡
 * 每個城市的完整站點都載進記憶體。
 *
 * 記憶體帳（2026-08-21 實測，精簡格式每筆 122 bytes）：
 *   台北 28,742 站 ≈ 3.4 MB、台中 14,050 站 ≈ 1.7 MB，六都合計估 12 到 13 MB。
 *   （改精簡格式前是每城市約 4 MB × 6 = 24 MB，而且資料還是**殘缺的**。）
 * 擴到 17 個縣市大約 20 MB —— 還在 128 MB 之內，但搜尋是把它們同時攤平比對，
 * 峰值會再翻倍，沒有實測過就不要動這份清單。
 */
export const MAJOR_CITIES = [
  "Taipei",
  "NewTaipei",
  "Taoyuan",
  "Taichung",
  "Tainan",
  "Kaohsiung",
];

/**
 * cron 預熱清單 —— 跟搜尋清單分開。
 *
 * **2026-11-14 從 17 個縣市縮到北北桃 3 個**（ADR-031），理由是額度：
 * 預熱 17 個縣市是在為一個不存在的全國使用者群每天付費。這個 App 的
 * 使用者在林口通勤，`citiesNear()` 對那個座標回傳的就是這三個。
 *
 * **不在這份清單裡的縣市仍然查得到**，走 lazy：使用者路徑會抓第一頁並在
 * 回應裡標 `partial.truncatedCities`（ADR-023）。代價只是該縣市第一次
 * 查詢比較慢，而且只有真的有人用才付那個錢。
 *
 * ⚠️ 要加縣市回來之前先算額度帳（見 TTL_CITY_STOPS 上面那段的算法），
 * 不要因為「涵蓋多一點比較好」就加 —— 2026-08-25 金鑰就是這樣被停權的。
 * 12/1 量到真實月消耗之後才有依據。
 */
export const WARM_CITIES = [
  "Taipei",
  "NewTaipei",
  "Taoyuan",
];

/**
 * 每班預熱幾個城市。
 *
 * 每個城市 3 支 API，但**不是 3 個 request**：站牌那支要分頁，
 * 台北（28,742 站）要 3 頁、台中（14,050 站）2 頁，小縣市 1 頁。
 * 所以一班 3 城市是 9 到 15 個 request，讓路機制下約 5 到 8 分鐘，
 * 仍在 WARM_DEADLINE_MS 之內；真的來不及會被截止保護擋下並列出跳過的縣市。
 */
export const CITIES_PER_RUN = 3;

/**
 * 依 cron 觸發時間決定這一班要熱哪些城市。
 *
 * 排程是每小時一班，每班 3 個城市，用小時數當 offset 在 17 個城市的環上滑動。
 * 因為 gcd(3, 17) = 1，24 小時內每個城市都會被輪到（實際上約 4 次），
 * 不會有哪個縣市被漏掉。
 *
 * 為什麼不是「一次熱完 17 個」：TDX 每分鐘只有 5 次額度，51 個 request 就算
 * 讓路排隊也要跑十幾分鐘，超過 Cloudflare scheduled worker 的執行時間上限風險太高。
 * 拆成每小時 9 個，每班約 3 分鐘，安全很多。
 *
 * 用 UTC 小時而不是比對 cron 字串，是為了避免 wrangler.toml 改排程時要同步改
 * 這裡（字串對不上會靜默退回預設，不會有任何錯誤訊息）。
 */
export function citiesToWarm(scheduledTimeMs: number): string[] {
  const hour = new Date(scheduledTimeMs).getUTCHours();
  const start = (hour * CITIES_PER_RUN) % WARM_CITIES.length;
  return Array.from(
    { length: CITIES_PER_RUN },
    (_, i) => WARM_CITIES[(start + i) % WARM_CITIES.length]!,
  );
}

/**
 * 依座標粗估使用者所在區域，回傳該「區域內 + 相鄰」的城市清單。
 *
 * 目的：TDX 個人會員 rate limit 嚴，不能每次都 fan-out 全 6 都市。
 * 用簡單 bbox 判斷縣市區，最多查 2-3 個城市足夠覆蓋附近站點。
 */
export function citiesNear(lat: number, lon: number): string[] {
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
//
// ⚠️ TDX 會把 null 欄位整個從 JSON 省略，所以「回應裡沒看到某欄位」不等於
//    「schema 沒有這個欄位」。以下型別是照 2026-08 實際回應逐字核對過的。
//

interface TdxStopRaw {
  StopUID: string;
  StopID: string;
  StopName: { Zh_tw?: string; En?: string };
  StopPosition: { PositionLon: number; PositionLat: number };
  /** 站牌「實際所在」縣市代碼（TPE/NWT/…）。跨市路線會跟 UID 前綴不同。 */
  LocationCityCode?: string;
  /**
   * ⚠️ **`BusStop` 根本沒有這個欄位。**
   *
   * 2026-08-21 用不帶 `$select` 的請求拿到完整欄位清單，一共 13 個：
   * `StopUID StopID AuthorityID StopName StopPosition StopAddress Bearing
   *  StationID City CityCode LocationCityCode UpdateTime VersionID`
   * —— 沒有 LocationCity，也沒有任何行政區欄位。
   *
   * 留著這一行是當**警告標記**：曾經有一段 `if (raw.LocationCity)` 的分支，
   * 它從專案第一天起就沒有執行過，而且看起來完全正常。
   * 要加欄位進 STOP_SELECT 之前先跑 `scripts/probe-select.mjs`。
   */
  LocationCity?: string;
  /** 資料「業管」縣市（例：蘆洲總站由北市業管，City=Taipei 但 LocationCityCode=NWT） */
  City?: string;
  CityCode?: string;
  Bearing?: string;
  StopAddress?: string;
}

interface TdxEtaRaw {
  PlateNumb?: string;
  StopUID?: string;
  StopID?: string;
  RouteUID?: string;
  RouteID?: string;
  RouteName?: { Zh_tw?: string };
  Direction?: 0 | 1;
  EstimateTime?: number; // seconds；未發車 / 末班已過時 TDX 直接省略此欄位
  StopStatus?: number;
  // 註：EstimatedTimeOfArrival **沒有**任何終點站欄位（2026-08 實測確認）。
  //     終點要靠 StopOfRoute 建的 destByRouteDir 索引補。
}

/**
 * /v2/Bus/Route —— 唯一有「頭尾牌」的地方。
 *
 * 這兩個欄位是使用者站在站牌前，抬頭會在車頭跑馬燈看到的字（310 → 板橋 / 士林），
 * 跟站序最後一站（捷運芝山站(福國)）不一定一樣。對通勤查詢來說牌名比較好認。
 *
 * 方向對應（用 310 驗證過）：
 *   Direction 0 → DestinationStopNameZh
 *   Direction 1 → DepartureStopNameZh
 */
interface TdxRouteRaw {
  RouteUID?: string;
  RouteID?: string;
  DepartureStopNameZh?: string;
  DestinationStopNameZh?: string;
}

interface TdxStopOfRouteRaw {
  RouteUID?: string;
  RouteID?: string;
  RouteName?: { Zh_tw?: string };
  Direction?: 0 | 1;
  /**
   * 附屬路線。同一條 RouteUID 會因為分叉 / 去返程而有多筆 StopOfRoute 記錄
   * （例：310 有「310往板橋」「310往士林」加上基礎路線共 4 筆），這就是
   * 附近站牌卡片會出現重複路線的根因。
   */
  SubRouteUID?: string;
  SubRouteName?: { Zh_tw?: string };
  // 註：StopOfRoute **沒有** DepartureStopNameZh / DestinationStopNameZh
  //     （2026-08 實測確認，那兩個欄位在 /v2/Bus/Route 才有）。
  Stops?: Array<{
    StopUID?: string;
    StopName?: { Zh_tw?: string };
    StopSequence?: number;
  }>;
}

// ──────────────────────────────────────────────────
// Transforms
// ──────────────────────────────────────────────────
/**
 * 站牌所在縣市的顯示字串。
 *
 * 順序刻意是 LocationCityCode 優先於 City：City 是「業管單位」而不是地理位置，
 * 例如蘆洲總站 City=Taipei 但 LocationCityCode=NWT，實際在新北。要顯示給使用者
 * 看「這站在哪」，LocationCityCode 才是對的。
 *
 * 為什麼不再看 LocationCity：實測 /v2/Bus/Stop/City/Taipei 根本不回這個欄位，
 * 而且改用 $select 之後我們也沒有要它（見 STOP_SELECT，只放實際回應裡看過的
 * 欄位名，沒看過的不敢放，$select 打錯欄位 TDX 會直接 400）。既然永遠拿不到，
 * 就不留一段假裝會用到的分支。少了它反而一致：所有縣市都是 CITY_CODE_TO_PATH
 * 的英文代稱，不會有些回中文有些回英文。
 */
function stopCityLabel(raw: Pick<TdxStopRaw, "LocationCityCode" | "City">): string {
  if (raw.LocationCityCode) {
    const mapped = CITY_CODE_TO_PATH[raw.LocationCityCode];
    if (mapped) return mapped;
  }
  return raw.City ?? "";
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

/** 路線去重與終點查表的共用 key */
function routeDirKey(routeId: string, direction: 0 | 1): string {
  return `${routeId}|${direction}`;
}

function normalizeDirection(d: unknown): 0 | 1 {
  return d === 1 ? 1 : 0;
}

/**
 * @param destByRouteDir 由 StopOfRoute 建的「路線+方向 → 終點站」索引。
 *   ETA 回應本身沒有任何終點欄位，只能靠這張表補。
 */
function toStopETA(
  eta: TdxEtaRaw,
  destByRouteDir?: Map<string, string>,
): StopETA | null {
  const routeId = eta.RouteUID ?? eta.RouteID ?? "";
  const routeNameZh = eta.RouteName?.Zh_tw ?? "";
  if (!routeId || !routeNameZh) return null;
  const direction = normalizeDirection(eta.Direction);
  return {
    routeId,
    routeNameZh,
    direction,
    destination: destByRouteDir?.get(routeDirKey(routeId, direction)) ?? "",
    etaSeconds:
      typeof eta.EstimateTime === "number" ? eta.EstimateTime : null,
    plateNumber: eta.PlateNumb,
    status: deriveStatus(eta),
  };
}

/**
 * 取一筆 StopOfRoute 的終點站名。
 *
 * StopOfRoute 沒有終點欄位，所以用「這條附屬路線站序的最後一站」當終點。
 * 這比 /v2/Bus/Route 的 DestinationStopNameZh 多一個好處：那個欄位是整條
 * 路線共用的慣用頭尾牌，分不出方向，而站序最後一站天生就是方向正確的。
 *
 * 不假設 Stops 已排序：有 StopSequence 就取最大值那筆，沒有才退回陣列末端。
 */
function terminusOf(stops: NonNullable<TdxStopOfRouteRaw["Stops"]>): string {
  if (stops.length === 0) return "";
  const hasSeq = stops.some((s) => typeof s.StopSequence === "number");
  const last = hasSeq
    ? stops.reduce((a, b) => ((b.StopSequence ?? -1) > (a.StopSequence ?? -1) ? b : a))
    : stops[stops.length - 1]!;
  return last.StopName?.Zh_tw ?? "";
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
 * 這是核心優化：TDX 個人會員每分鐘只有 5 次額度，不能每次 nearby/search 都打
 * TDX。改為第一次使用某城市時，一次抓該城市所有站點（單次 call），之後
 * 24h 內所有 nearby/search 全走 Worker 記憶體，0 TDX call。
 *
 * 雙北合計 ~15,000 站，每站 ~400 bytes JSON → 6 MB，Worker 記憶體可容。
 */
/**
 * 這兩個 path builder 被一般查詢與 cron 預熱共用。
 * 抽出來是為了避免預熱打的 URL 跟查詢打的 URL 長得不一樣 —— 只要差一個字元，
 * 快取 key 就對不上，預熱等於白做。
 */
/**
 * 城市站點的分頁查詢。
 *
 * ⚠️ **`$top` 不能拿來當「全部」用。** 2026-08-21 實測：台北有 28,742 個站牌，
 * 但原本的 `$top=9999` 只拿回 9,999 筆 —— **漏掉 65%，而且完全沒有錯誤訊息**。
 * 台中漏 29%。使用者附近的站牌可能根本不在資料裡，搜尋涵蓋率也只有三分之一。
 *
 * 現在改成 `$skip` 分頁抓完，並用 `$select` 只要索引需要的欄位
 * （原始回應有 AuthorityID / GeoHash / UpdateTime / VersionID / StationID，
 * 我們一個都沒用到，去掉之後傳輸量少很多）。
 */
const STOP_PAGE_SIZE = 10_000;
/**
 * 索引真正需要的欄位。
 *
 * ⚠️ 這裡**只放實際回應裡看過的欄位名**。`$select` 打錯 TDX 會直接 400
 * （實測回 `odata語法錯誤: No property or field 'X' exists in type 'BusStop'`），
 * 而單元測試的 fetch 是假的攔不到，所以改動這一行之後一定要跑
 * `scripts/probe-select.mjs`。
 *
 * 曾經想放 `LocationTown` —— 2026-08-21 probe 證實 `BusStop` **沒有這個欄位**。
 */
const STOP_SELECT = "StopUID,StopName,StopPosition,StopAddress,Bearing,City,LocationCityCode";

const cityStopsPage = (cityPath: string, skip: number) =>
  `/v2/Bus/Stop/City/${cityPath}` +
  `?$top=${STOP_PAGE_SIZE}&$skip=${skip}&$select=${STOP_SELECT}&$format=JSON`;

/** 快取 key。不是真的 API 路徑，只是這份精簡資料的識別字串。 */
const cityStopsCacheKey = (cityPath: string) => `stops-compact/${cityPath}`;

/**
 * 精簡站點格式：array-of-arrays，沒有重複的欄位名。
 *
 * 為什麼值得：台北 `$select` 後的 JSON 是 9.54 MB，壓成這個格式只剩 **3.36 MB**
 * （每筆 122 bytes）。而原本存的「TDX 原始回應（還被截斷）」是 4.04 MB —— 
 * **資料變完整，體積反而更小。**
 *
 * 欄位順序固定，改動就要升 KV_PREFIX 版本。
 */
type CompactStop = [
  uid: string,
  nameZh: string,
  nameEn: string,
  lat: number,
  lon: number,
  bearing: string,
  address: string,
  /** 已經解析好的縣市顯示字串（不是原始 code），見 stopCityLabel */
  city: string,
];

/** CompactStop 的欄位位置。用具名常數讀，程式碼裡才不會出現裸的 `s[3]`。 */
const S_UID = 0,
  S_ZH = 1,
  S_EN = 2,
  S_LAT = 3,
  S_LON = 4,
  S_BEARING = 5,
  S_ADDR = 6,
  S_CITY = 7;

function compactStop(raw: TdxStopRaw): CompactStop {
  return [
    raw.StopUID,
    raw.StopName?.Zh_tw ?? "",
    raw.StopName?.En ?? "",
    raw.StopPosition?.PositionLat ?? 0,
    raw.StopPosition?.PositionLon ?? 0,
    raw.Bearing ?? "",
    raw.StopAddress ?? "",
    // 縣市在「壓縮的時候」就解析完，不是查詢時才算：這份資料會被快取 24 小時，
    // 一次解析換掉每次查詢都要重算，也讓快取內容自己就看得懂。
    stopCityLabel(raw),
  ];
}

function compactToBusStop(s: CompactStop): BusStop {
  return {
    stopId: s[S_UID],
    stopNameZh: s[S_ZH],
    stopNameEn: s[S_EN],
    city: s[S_CITY],
    lat: s[S_LAT],
    lon: s[S_LON],
    ...(s[S_BEARING] ? { bearing: s[S_BEARING] } : {}),
    ...(s[S_ADDR] ? { address: s[S_ADDR] } : {}),
  };
}

/** 分頁抓完一個城市的站點並壓成精簡格式 */
async function fetchAllCityStops(
  cityPath: string,
  fetchPage: GatedFetch,
): Promise<CompactStop[]> {
  const out: CompactStop[] = [];
  for (let page = 0; page < 10; page++) {
    const rows = await fetchPage<TdxStopRaw[]>(cityStopsPage(cityPath, page * STOP_PAGE_SIZE));
    for (const r of rows) out.push(compactStop(r));
    if (rows.length < STOP_PAGE_SIZE) return out;
  }
  // 10 頁 = 10 萬站，遠超過任何縣市。走到這裡代表 TDX 行為變了，要知道。
  console.warn(`[stops] ${cityPath} 超過 10 頁仍未取完，可能有資料被漏掉`);
  return out;
}
const cityStopOfRoutePath = (cityPath: string) =>
  `/v2/Bus/StopOfRoute/City/${cityPath}?$top=9999&$format=JSON`;
const cityRoutesPath = (cityPath: string) =>
  `/v2/Bus/Route/City/${cityPath}?$top=9999&$format=JSON`;

/**
 * 「只有第一頁」的快取。TTL 一小時，剛好對齊 cron 的節奏 ——
 * cron 補完完整版之後這份就沒人讀了，讓它自己過期就好。
 *
 * ⚠️ 不能低於 KV_MIN_TTL_SEC（3600），否則只會存在記憶體裡，
 * 每個新 isolate 都要重抓第一頁，反而更浪費額度。
 */
const TTL_CITY_STOPS_PARTIAL = 3600;
const cityStopsPartialKey = (cityPath: string) => `stops-page1/${cityPath}`;

export interface CityStops {
  stops: CompactStop[];
  /** true = 只有第一頁，這個城市還有站牌沒被看到 */
  truncated: boolean;
}

async function fetchFirstCityStopsPage(
  cityPath: string,
  fetchPage: GatedFetch,
): Promise<CompactStop[]> {
  const rows = await fetchPage<TdxStopRaw[]>(cityStopsPage(cityPath, 0));
  return rows.map(compactStop);
}

/**
 * 使用者路徑取站牌。**最多只打一個 TDX request。**
 *
 * 為什麼不在這裡分頁（2026-08-21 線上實測學到的）：
 * `searchStopsByName` 一次要 6 個城市，分頁之後冷快取的一次查詢需要 10 到 20 個
 * request，而 TDX 每分鐘只有 5 次 —— **在額度上不可能在單一請求內完成**。
 * 而且 `fetchAllCityStops` 只要有一頁撞 429 就整城 throw，前幾頁花掉的額度連同
 * 資料一起蒸發。線上實測：一次 `/search` 花 106 秒、回 502、六都全滅。
 *
 * 所以分工改成：
 *   - **使用者路徑（這裡）**：只抓第一頁，回得快，並誠實標記 `truncated`
 *   - **cron 預熱（warmCityStatic）**：分頁抓完整，有讓路機制，寫 24 小時 TTL
 *
 * 使用者拿到的是「這個專案至今一直在給的量」，完整版由 cron 在當天補上。
 */
async function getCityStops(env: Env, cityPath: string): Promise<CityStops> {
  // 完整版（cron 寫的）永遠優先
  const full = await cachedPeek<CompactStop[]>(env, cityStopsCacheKey(cityPath), TTL_CITY_STOPS);
  if (full) return { stops: full, truncated: false };

  const page1 = await cachedCompute<CompactStop[]>(
    env,
    cityStopsPartialKey(cityPath),
    TTL_CITY_STOPS_PARTIAL,
    (fetchPage) => fetchFirstCityStopsPage(cityPath, fetchPage),
  );

  if (page1.length < STOP_PAGE_SIZE) {
    // 不滿一頁 = 這個城市本來就這麼小，第一頁就是全部（花蓮 350 站就是這種）。
    // 升格存成完整版，別讓小縣市每小時被重抓一次。
    await cachePut(env, cityStopsCacheKey(cityPath), page1, TTL_CITY_STOPS);
    return { stops: page1, truncated: false };
  }
  return { stops: page1, truncated: true };
}

/**
 * 補完某**一個**城市的全部站牌。
 *
 * 只給「非查不可」的情境用（例：`getStopDetail` 在第一頁找不到那一站）。
 * 單一城市最多 3 個 request，不是 fan-out，額度算得過來；而且補完會寫進
 * 完整版快取，下一個人就不用再補。
 */
async function getFullCityStops(env: Env, cityPath: string): Promise<CompactStop[]> {
  return await cachedCompute<CompactStop[]>(
    env,
    cityStopsCacheKey(cityPath),
    TTL_CITY_STOPS,
    (fetchPage) => fetchAllCityStops(cityPath, fetchPage),
  );
}

/**
 * cron 預熱：強制重抓某城市的靜態資料並覆寫 KV。
 *
 * 每個城市 3 個 TDX request（站點 + StopOfRoute + Route 頭尾牌）。
 *
 * ⚠️ **一定要循序，不能用 Promise.all。** TDX 個人會員每分鐘只有 5 次額度，
 * 三個併發再加上下一個城市就直接超標。2026-08-20 第一次線上 cron 就是這樣掛的：
 * 第一個城市 Taipei 成功，其餘 10 個全部 429。
 *
 * 每一發之前會先確認視窗還留得下 RESERVE_FOR_USERS 次給使用者的即時查詢，
 * 不夠就等到視窗重置。所以預熱會很慢（這是刻意的），但不會排擠使用者。
 */
export interface WarmCityResult {
  city: string;
  /** 三支 API 全部成功才是 true */
  ok: boolean;
  /** 已完成幾支。用來分辨「完全沒做」與「做到一半被截斷」 */
  done: number;
  total: number;
  error?: string;
  /** 因為超過截止時間而停下來（不是失敗，是主動放棄） */
  deadlineHit?: boolean;
  elapsedMs: number;
}

/**
 * 預熱單一城市的三支靜態 API。
 *
 * 截止檢查點放在「每支 API 之前」，所以最大超時 = 一次 awaitRateBudget 的等待
 * （≤60 秒）+ 一個 request 的時間。以 10 分鐘截止計算，最晚約 11 分鐘結束，
 * 仍在 Cloudflare 的 15 分鐘上限內。
 *
 * 沒有傳 deadlineAtMs 就不做截止檢查（測試與手動呼叫用）。
 */
export async function warmCityStatic(
  env: Env,
  cityPath: string,
  deadlineAtMs?: number,
): Promise<WarmCityResult> {
  const t0 = Date.now();
  // 三份工作，但**不是三個 request**：站牌那份要分頁，大縣市會打到 3 次
  // （台北 28,742 站 ÷ 每頁 10,000）。refreshCompute 在每一頁之前都會讓路，
  // 所以多打幾次不會排擠使用者，只是會更慢，這由截止時間保護收尾。
  const jobs: Array<() => Promise<unknown>> = [
    () =>
      refreshCompute<CompactStop[]>(
        env,
        cityStopsCacheKey(cityPath),
        TTL_CITY_STOPS,
        RESERVE_FOR_USERS,
        (fetchPage) => fetchAllCityStops(cityPath, fetchPage),
      ),
    () => tdxRefreshCached(env, cityStopOfRoutePath(cityPath), TTL_STATIC_ROUTES, RESERVE_FOR_USERS),
    () => tdxRefreshCached(env, cityRoutesPath(cityPath), TTL_STATIC_ROUTES, RESERVE_FOR_USERS),
  ];
  let done = 0;
  try {
    for (const job of jobs) {
      if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
        return {
          city: cityPath, ok: false, done, total: jobs.length,
          deadlineHit: true, elapsedMs: Date.now() - t0,
        };
      }
      await job();
      done++;
    }
    return { city: cityPath, ok: true, done, total: jobs.length, elapsedMs: Date.now() - t0 };
  } catch (e) {
    return {
      city: cityPath, ok: false, done, total: jobs.length,
      error: (e as Error).message, elapsedMs: Date.now() - t0,
    };
  }
}

export interface WarmSummary {
  /** 這一班原本打算熱的城市 */
  cities: string[];
  completed: string[];
  failed: WarmCityResult[];
  /** 做到一半被截止時間打斷 */
  truncated: WarmCityResult[];
  /** 完全沒輪到就結束了 */
  skipped: string[];
  /**
   * 整班在開始前就放棄的原因（目前只有一種：拿不到 TDX token）。
   * 有值代表 `cities` 是空的，而且**不是因為沒缺**。
   */
  abortedReason?: string;
  totalMs: number;
  deadlineMs: number;
}

const fmtDuration = (ms: number) =>
  ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;

/**
 * 跑完一班 cron 預熱。
 *
 * 逐城市循序（城市內的三支 API 也是循序），因為併發是 TDX 每分鐘 5 次限制下
 * 最危險的模式 —— 2026-08-20 線上第一次 cron 就是每城市併發 3 個而全面 429。
 *
 * 任何被跳過或截斷的城市都會明確印出來。**不能靜默砍掉工作量**，否則
 * log 看起來會像「這班順利跑完」，實際上有縣市完全沒熱到。
 */
/**
 * 問 KV「哪些縣市已經有完整版站牌」。
 *
 * ⚠️ **一定要用 `list` 而不是逐一去讀。** `cachedPeek` 會把 value 整個拉回來，
 * 17 個縣市就是 20 MB 以上被塞進 isolate 記憶體 —— 只為了回答一個「有沒有」。
 * `list` 只回 key 名，不搬 value。
 *
 * 這個查詢**完全不吃 TDX 額度**，只花 KV 讀取（每日 10 萬次額度裡的個位數）。
 *
 * KV 的 list 是最終一致的，剛過期的 key 可能還列得出來。這無所謂：
 * 最壞情況是某個縣市這一班沒被補到，輪替表下一輪還是會輪到它。
 *
 * ⚠️ **回 `null` 代表「不知道」，跟回空集合的「確定一個都沒有」是兩件事。**
 * 沒綁 KV（本機）或 list 爆掉的時候，把它當成「全部都缺」的話，
 * 每一班都會挑到 WARM_CITIES 最前面那三個，**輪替表等於死掉，
 * 其餘 14 個縣市永遠不會被預熱** —— 那比不做這個功能還糟。
 * 不知道的時候要退回純輪替。
 */
export async function citiesWithFullStops(env: Env): Promise<Set<string> | null> {
  if (!env.CACHE) return null;
  const out = new Set<string>();
  const prefix = kvKey(cityStopsCacheKey(""));
  try {
    let cursor: string | undefined;
    for (;;) {
      const res = await env.CACHE.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const k of res.keys) out.add(k.name.slice(prefix.length));
      if (res.list_complete) break;
      cursor = res.cursor;
    }
  } catch (e) {
    console.warn(`[cron] 盤點 KV 失敗，這一班改用純輪替: ${(e as Error).message}`);
    return null;
  }
  return out;
}

export async function warmScheduledCities(
  env: Env,
  scheduledTimeMs: number,
  deadlineMs = WARM_DEADLINE_MS,
): Promise<WarmSummary> {
  const t0 = Date.now();
  const deadlineAtMs = t0 + deadlineMs;

  // **先確認拿得到 token，拿不到就整班放棄。**
  //
  // 2026-11-15：金鑰因點數用盡被停權期間，每一班都是「三個縣市各自重試一次
  // token、各自失敗」—— 一天 72 次註定失敗的 auth 請求，log 也被三份一模一樣的
  // 錯誤塞滿。`getTdxToken` 失敗時不快取，所以每個縣市都會再試一次。
  //
  // token 是整班的共同前提：拿不到就沒有任何縣市能成功，試三次只是把同一個
  // 失敗印三遍。改成先探一次，失敗就印一行走人（72 → 24 次/日）。
  //
  // **刻意不停用 cron。** 停掉要靠一個人類在 12/1 記得打開，而忘記的後果是
  // 靜默永不預熱 —— 這個專案一再被咬的那個形狀。保持武裝、月初自動恢復。
  try {
    await getTdxToken(env);
  } catch (e) {
    const reason = (e as Error).message;
    console.warn(`[cron] 本班放棄：拿不到 TDX token。0 個資料請求。${reason}`);
    return {
      cities: [],
      completed: [],
      failed: [],
      truncated: [],
      skipped: [],
      abortedReason: reason,
      totalMs: Date.now() - t0,
      deadlineMs,
    };
  }

  const warmed = await citiesWithFullStops(env);

  // **只補缺。輪替表不再填滿空位。**
  //
  // 2026-11-14（ADR-031）：TTL 就是刷新週期 —— key 還在，代表那個縣市的資料
  // 仍在有效期內，這一班就不該碰它。先前會用輪替表把名額填滿到 CITIES_PER_RUN，
  // 那在「清單 17 個、每班 3 個」時只是浪費；但清單縮到 3 個之後，填滿等於
  // **每小時重熱全部縣市（24 次/日）**，比縮之前更糟。
  //
  // warmed === null 是「盤點不出來」（沒綁 KV 或 list 爆掉），這時退回輪替表，
  // 否則會變成永遠不預熱。
  const fallback = warmed === null;
  const cities = fallback
    ? citiesToWarm(scheduledTimeMs)
    : WARM_CITIES.filter((c) => !warmed.has(c)).slice(0, CITIES_PER_RUN);

  if (cities.length === 0) {
    console.log(
      `[cron] 本班無事可做：${WARM_CITIES.length} 個縣市的完整版都還在有效期內` +
        `（TTL ${Math.round(TTL_CITY_STOPS / 86400)} 天）。0 個 TDX request。`,
    );
  } else {
    console.log(
      `[cron] 本班預熱 ${cities.length} 個縣市: ${cities.join(", ")}` +
        (fallback
          ? "（⚠️ KV 盤點不出來，退回輪替表）"
          : `（補缺；KV 已有完整版 ${warmed.size}/${WARM_CITIES.length}）`) +
        `，截止 ${fmtDuration(deadlineMs)}`,
    );
  }

  const results: WarmCityResult[] = [];
  const skipped: string[] = [];

  for (let i = 0; i < cities.length; i++) {
    const city = cities[i]!;
    if (Date.now() >= deadlineAtMs) {
      skipped.push(...cities.slice(i));
      break;
    }
    const r = await warmCityStatic(env, city, deadlineAtMs);
    results.push(r);
    const state = r.ok ? "完成" : r.deadlineHit ? "截斷" : "失敗";
    console.log(`[cron]   ${city} ${state} ${r.done}/${r.total}，耗時 ${fmtDuration(r.elapsedMs)}`);
    if (r.deadlineHit) {
      skipped.push(...cities.slice(i + 1));
      break;
    }
  }

  const summary: WarmSummary = {
    cities,
    completed: results.filter((r) => r.ok).map((r) => r.city),
    failed: results.filter((r) => !r.ok && !r.deadlineHit),
    truncated: results.filter((r) => r.deadlineHit === true),
    skipped,
    totalMs: Date.now() - t0,
    deadlineMs,
  };

  console.log(
    `[cron] 本班結束：完成 ${summary.completed.length}/${cities.length}，總耗時 ${fmtDuration(summary.totalMs)}`,
  );
  for (const f of summary.failed) {
    console.error(`[cron]   ✗ ${f.city} 失敗（已完成 ${f.done}/${f.total}）: ${f.error}`);
  }
  for (const t of summary.truncated) {
    console.warn(
      `[cron]   ⏱ ${t.city} 被截斷，只完成 ${t.done}/${t.total} —— 已達 ${fmtDuration(deadlineMs)} 截止時間`,
    );
  }
  if (skipped.length > 0) {
    const hoursToNextTurn = Math.ceil(WARM_CITIES.length / CITIES_PER_RUN);
    console.warn(
      `[cron]   ⚠ 完全沒輪到: ${skipped.join(", ")} —— 這些縣市這一班沒被預熱，` +
        `約 ${hoursToNextTurn} 小時後才會再輪到。若經常出現，代表 TDX 額度被使用者流量吃滿，` +
        `該考慮商用會員或減少 CITIES_PER_RUN。`,
    );
  }

  return summary;
}

/**
 * 建「路線+方向 → 車頭牌」索引。
 *
 * /v2/Bus/Route 是整個公車 API 裡唯一有頭尾牌的地方，而且它一條路線一筆，
 * 資料量遠小於 StopOfRoute，多打這一支的成本很低（24h 快取 + KV）。
 */
async function getCityHeadsigns(
  env: Env,
  cityPath: string,
): Promise<Map<string, string>> {
  const routes = await tdxFetchCached<TdxRouteRaw[]>(
    env,
    cityRoutesPath(cityPath),
    TTL_STATIC_ROUTES,
  );
  const map = new Map<string, string>();
  for (const r of routes) {
    const routeId = r.RouteUID ?? r.RouteID ?? "";
    if (!routeId) continue;
    // 去程(0)開往 Destination，返程(1)開回 Departure
    if (r.DestinationStopNameZh) {
      map.set(routeDirKey(routeId, 0), r.DestinationStopNameZh);
    }
    if (r.DepartureStopNameZh) {
      map.set(routeDirKey(routeId, 1), r.DepartureStopNameZh);
    }
  }
  return map;
}

interface CityRouteIndex {
  /** StopUID → 經過此站的路線，已依 routeId+direction 去重 */
  byStop: Map<string, StopRoute[]>;
  /** `routeId|direction` → 終點站名。ETA 沒有終點欄位，靠這張表補。 */
  destByRouteDir: Map<string, string>;
}

/**
 * 由整城市的 StopOfRoute 建索引。cached 24h（且已進 KV）。
 *
 * 這裡做兩件原本沒做的事：
 *
 * 1. **去重**。TDX 的 StopOfRoute 是「一條附屬路線一筆」，310 就有 4 筆
 *    （310往板橋 / 310往士林 / 加上基礎路線的去返程），原本逐筆 push 會讓
 *    同一張站牌卡片出現 4 次「310」。改成同站同 routeId+direction 只留一筆。
 *
 * 2. **補終點**。StopOfRoute 沒有終點欄位，用該附屬路線站序的最後一站當終點，
 *    同時建 destByRouteDir 給 ETA 用。
 */
async function getCityRouteIndex(
  env: Env,
  cityPath: string,
): Promise<CityRouteIndex> {
  const [data, headsigns] = await Promise.all([
    tdxFetchCached<TdxStopOfRouteRaw[]>(
      env,
      cityStopOfRoutePath(cityPath),
      TTL_STATIC_ROUTES,
    ),
    // 頭尾牌拿不到不是致命問題，退回站序最後一站即可
    getCityHeadsigns(env, cityPath).catch((e) => {
      console.error(`[headsigns] ${cityPath}:`, (e as Error).message);
      return new Map<string, string>();
    }),
  ]);

  const byStop = new Map<string, StopRoute[]>();
  const destByRouteDir = new Map<string, string>();
  /** StopUID → 已收錄的 routeId|direction，用來去重 */
  const seenPerStop = new Map<string, Set<string>>();

  for (const r of data) {
    const routeId = r.RouteUID ?? r.RouteID ?? "";
    const routeNameZh = r.RouteName?.Zh_tw ?? "";
    if (!routeId || !routeNameZh) continue;

    const direction = normalizeDirection(r.Direction);
    const key = routeDirKey(routeId, direction);
    const stops = r.Stops ?? [];

    // 優先用車頭牌（使用者站在站牌前對照得到的字），沒有才退回站序最後一站
    const destination = headsigns.get(key) || terminusOf(stops);

    // 第一個有終點的附屬路線說了算（分叉路線的各分支終點通常相同）
    if (destination && !destByRouteDir.has(key)) destByRouteDir.set(key, destination);

    const stopRoute: StopRoute = { routeId, routeNameZh, direction, destination };

    for (const s of stops) {
      if (!s.StopUID) continue;
      let seen = seenPerStop.get(s.StopUID);
      if (!seen) {
        seen = new Set();
        seenPerStop.set(s.StopUID, seen);
      }
      if (seen.has(key)) continue; // 同站同路線同方向已收錄過
      seen.add(key);

      const arr = byStop.get(s.StopUID);
      if (arr) arr.push(stopRoute);
      else byStop.set(s.StopUID, [stopRoute]);
    }
  }

  return { byStop, destByRouteDir };
}

/**
 * 批次查多個 StopUID 的 ETA（用 OData or 串接）。回傳以 StopUID 為 key 的索引。
 * cached 15s（TDX 資料本身 20s 刷新）。URL filter 可到 ~400 站，本列表上限 30 站綽綽有餘。
 */
interface EtaBatchResult {
  byStop: Map<string, StopETA[]>;
  /** TDX 額度見底，這批 ETA 是過期資料 */
  stale: boolean;
  ageSec?: number;
}

async function getStopETAsBatch(
  env: Env,
  cityPath: string,
  stopUIDs: string[],
): Promise<EtaBatchResult> {
  if (stopUIDs.length === 0) return { byStop: new Map(), stale: false };
  // sort 以提升 cache 命中率（相同集合 → 相同 key）
  const sorted = [...stopUIDs].sort();
  const filter = sorted
    .map((uid) => `StopUID eq '${uid}'`)
    .join(" or ");
  const path =
    `/v2/Bus/EstimatedTimeOfArrival/City/${cityPath}` +
    `?$filter=${encodeURIComponent(filter)}&$top=500&$format=JSON`;

  const eta = await tdxFetchCachedStaleOk<TdxEtaRaw[]>(env, path, TTL_ETA);
  const byStop = new Map<string, StopETA[]>();
  for (const raw of eta.data) {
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
  return {
    byStop,
    stale: eta.stale,
    ...(eta.ageSec !== undefined ? { ageSec: eta.ageSec } : {}),
  };
}

/**
 * 把 BusStop 陣列批次補上 routes + nextETAs（按 city grouping 發 TDX batch）。
 * - routes: 24h cache → 絕大多數 call 0 成本
 * - ETAs: 15s cache per city+stopSet → 有 burst 時 share
 */
/**
 * 上游全數失敗。丟這個例外讓 handler 回 502，而不是回 200 加空陣列。
 *
 * 為什麼重要：2026-08-20 憑證設錯時，API 回的是 HTTP 200、20 筆站牌、routes 全空，
 * 從回應完全看不出上游有問題，只有 wrangler tail 查得到。前端也無從分辨
 * 「附近真的沒站牌」與「TDX 掛了」。
 */
export class UpstreamUnavailableError extends Error {
  readonly cities: string[];
  constructor(cities: string[]) {
    super(`所有上游城市都失敗: ${cities.join(", ")}`);
    this.name = "UpstreamUnavailableError";
    this.cities = cities;
  }
}

export interface StopQueryResult {
  stops: BusStop[];
  /** TDX 額度見底，ETA 是過期資料 */
  etaStale: boolean;
  etaAgeSec?: number;
  /** 站點清單抓不到的城市 —— 這些城市的站牌完全不會出現在結果裡 */
  failedCities: string[];
  /**
   * 站牌清單只拿到第一頁的城市 —— 站牌有，但**不是全部**。
   *
   * 跟 failedCities 是不同的事（那是完全沒有），也跟 degradedCities 不同
   * （那是站牌在、路線/ETA 缺）。三個都合在一起講的話使用者看不出差別。
   */
  truncatedCities: string[];
  /** 路線索引或 ETA 抓不到的城市 —— 站牌在，但 routes / destination / ETA 會缺 */
  degradedCities: string[];
}

interface DecorateResult {
  stops: BusStop[];
  degradedCities: string[];
  /** TDX 額度見底，ETA 用的是過期資料 */
  etaStale: boolean;
  etaAgeSec?: number;
}

async function decorateWithRoutesAndETAs(
  env: Env,
  stops: BusStop[],
): Promise<DecorateResult> {
  if (stops.length === 0) return { stops, degradedCities: [], etaStale: false };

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
  // 哪些城市的附加資料抓不到。站牌本身還在，但 routes / destination / ETA 會是空的。
  // 這種「半殘」狀態一定要往上報，否則前端只會看到空白，以為那些站沒有公車經過。
  const degraded = new Set<string>();

  const [routeIndexes, etaBatches] = await Promise.all([
    Promise.all(
      citiesInvolved.map((c) =>
        getCityRouteIndex(env, c).catch((e) => {
          console.error(`[routes index] ${c} failed:`, (e as Error).message);
          degraded.add(c);
          return {
            byStop: new Map<string, StopRoute[]>(),
            destByRouteDir: new Map<string, string>(),
          } satisfies CityRouteIndex;
        }),
      ),
    ),
    Promise.all(
      citiesInvolved.map((c) =>
        getStopETAsBatch(env, c, byCity.get(c)!).catch((e) => {
          console.error(`[eta batch] ${c} failed:`, (e as Error).message);
          degraded.add(c);
          return { byStop: new Map<string, StopETA[]>(), stale: false } satisfies EtaBatchResult;
        }),
      ),
    ),
  ]);

  // 3) merge 所有城市索引成單一 map
  const routeMap = new Map<string, StopRoute[]>();
  const destMap = new Map<string, string>();
  for (const idx of routeIndexes) {
    for (const [k, v] of idx.byStop) routeMap.set(k, v);
    for (const [k, v] of idx.destByRouteDir) destMap.set(k, v);
  }
  const etaMap = new Map<string, StopETA[]>();
  let etaStale = false;
  let etaAgeSec: number | undefined;
  for (const batch of etaBatches) {
    for (const [k, v] of batch.byStop) etaMap.set(k, v);
    if (batch.stale) {
      etaStale = true;
      // 多個城市都 stale 時取最舊的，別讓使用者以為只差幾秒
      if (batch.ageSec !== undefined) {
        etaAgeSec = Math.max(etaAgeSec ?? 0, batch.ageSec);
      }
    }
  }

  // 4) 為每個 stop 補 routes + nextETAs
  //    ETA 回應沒有終點欄位，這裡用 StopOfRoute 建的 destMap 補上
  return {
    stops: stops.map((s) => ({
      ...s,
      routes: routeMap.get(s.stopId) ?? [],
      nextETAs: withDestinations(etaMap.get(s.stopId) ?? [], destMap),
    })),
    degradedCities: [...degraded],
    etaStale,
    ...(etaAgeSec !== undefined ? { etaAgeSec } : {}),
  };
}

/**
 * 對多個城市抓站點清單，並記錄哪些失敗了。
 *
 * **全部失敗就丟例外**（→ 502），不能回空陣列假裝「附近沒站牌」。
 * 部分失敗則照常回傳拿得到的部分，但把失敗的城市帶出去讓上層告訴前端。
 */
async function fetchCityStopsTracked(
  env: Env,
  cities: string[],
  label: string,
): Promise<{ stops: CompactStop[][]; failedCities: string[]; truncatedCities: string[] }> {
  const settled = await Promise.all(
    cities.map(async (city) => {
      try {
        return { city, ok: true as const, data: await getCityStops(env, city) };
      } catch (e) {
        console.error(`[${label}] ${city} failed:`, (e as Error).message);
        return { city, ok: false as const, error: (e as Error).message };
      }
    }),
  );

  const failedCities = settled.filter((r) => !r.ok).map((r) => r.city);
  if (cities.length > 0 && failedCities.length === cities.length) {
    throw new UpstreamUnavailableError(failedCities);
  }

  const ok = settled.filter((r) => r.ok);
  return {
    stops: ok.map((r) => r.data.stops),
    failedCities,
    truncatedCities: ok.filter((r) => r.data.truncated).map((r) => r.city),
  };
}

/** 把 ETA 的 destination 從路線索引補回去（ETA 回應本身沒有這個欄位） */
function withDestinations(
  etas: StopETA[],
  destMap: Map<string, string>,
): StopETA[] {
  if (destMap.size === 0) return etas;
  return etas.map((e) =>
    e.destination
      ? e
      : { ...e, destination: destMap.get(routeDirKey(e.routeId, e.direction)) ?? "" },
  );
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
): Promise<StopQueryResult> {
  const targetCities = citiesNear(lat, lon);
  const { stops: cityResults, failedCities, truncatedCities } = await fetchCityStopsTracked(
    env,
    targetCities,
    "tdx nearby",
  );

  // 展平 + 去重（StopUID） + 用 haversine 精算距離 + 過濾在 radius 內
  //
  // 先算距離再組物件：距離過濾會刷掉絕大多數站牌（幾萬筆裡通常只留幾十筆），
  // 對每一筆都先 compactToBusStop 等於白配置幾萬個物件。
  const seen = new Set<string>();
  const withDistance: BusStop[] = [];
  for (const s of cityResults.flat()) {
    if (seen.has(s[S_UID])) continue;
    seen.add(s[S_UID]);
    const dist = haversineMeters(lat, lon, s[S_LAT], s[S_LON]);
    if (dist > radiusM) continue;
    withDistance.push({ ...compactToBusStop(s), distanceM: Math.round(dist) });
  }

  withDistance.sort((a, b) => (a.distanceM ?? 0) - (b.distanceM ?? 0));
  // 只取最近 20 站（ETA batch 太多 TDX URL 會超長），並一次補上 routes + nextETAs
  const top = withDistance.slice(0, 20);
  const d = await decorateWithRoutesAndETAs(env, top);
  return { ...d, failedCities, truncatedCities };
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
export async function searchStopsByName(env: Env, q: string): Promise<StopQueryResult> {
  const { stops: cityResults, failedCities, truncatedCities } = await fetchCityStopsTracked(
    env,
    MAJOR_CITIES,
    "tdx search",
  );

  const seen = new Set<string>();
  const matches: BusStop[] = [];
  const qLower = q.toLowerCase();
  for (const s of cityResults.flat()) {
    if (seen.has(s[S_UID])) continue;
    if (!s[S_ZH].includes(q) && !s[S_EN].toLowerCase().includes(qLower)) continue;
    seen.add(s[S_UID]);
    matches.push(compactToBusStop(s));
    if (matches.length >= 20) break;
  }
  const d = await decorateWithRoutesAndETAs(env, matches);
  return { ...d, failedCities, truncatedCities };
}

/** 單站詳情（含所有經過此站的路線） */
export async function getStopDetail(
  env: Env,
  stopUID: string,
): Promise<BusStopDetail | null> {
  const { cityPath } = parseStopUID(stopUID);
  if (!cityPath) return null;

  // 從 city-stops cache 找（不再額外打 TDX）
  const { stops: cityStops, truncated } = await getCityStops(env, cityPath);
  let found = cityStops.find((s) => s[S_UID] === stopUID);
  if (!found && truncated) {
    // 第一頁找不到**不等於**沒有這一站 —— 台北有 28,742 站，第一頁只裝得下 10,000。
    // 這裡直接回 404 的話會變成「查得到的站點詳情打不開」。單一城市補完最多
    // 3 個 request（不是 fan-out，額度算得過來），而且補完會寫進完整版快取。
    found = (await getFullCityStops(env, cityPath)).find((s) => s[S_UID] === stopUID);
  }
  if (!found) return null;
  const base = compactToBusStop(found);

  // 查此站經過的路線。
  //
  // 原本這裡另外打一支帶 $filter 的 StopOfRoute（額外一個 TDX request，而且
  // 那份結果沒去重也沒終點）。現在直接查整城市索引 —— 那份索引已經被 nearby
  // 用過、有 24h 快取也進了 KV，所以這裡是 0 個新的 TDX request，還順便拿到
  // 一致的去重與終點。
  let routes: StopRoute[] = [];
  try {
    const index = await getCityRouteIndex(env, cityPath);
    routes = index.byStop.get(stopUID) ?? [];
  } catch (e) {
    console.error("[tdx stopDetail routes] failed:", (e as Error).message);
  }

  return { ...base, routes };
}

/** 單站即時到站 */
export interface StopETAResult {
  etas: StopETA[];
  /** true 代表 TDX 額度見底，這是過期資料 */
  stale: boolean;
  ageSec?: number;
}

export async function getStopETA(
  env: Env,
  stopUID: string,
): Promise<StopETAResult> {
  const { cityPath } = parseStopUID(stopUID);
  if (!cityPath) return { etas: [], stale: false };

  const filter = encodeURIComponent(`StopUID eq '${stopUID}'`);
  const path =
    `/v2/Bus/EstimatedTimeOfArrival/City/${cityPath}?$filter=${filter}` +
    `&$top=40&$format=JSON`;

  // 路線索引拿來補終點站名（ETA 回應沒有這個欄位）。索引有 24h 快取 + KV，
  // 所以正常情況是 0 個新的 TDX request；真的失敗也只是終點留空，不影響 ETA。
  const [eta, index] = await Promise.all([
    tdxFetchCachedStaleOk<TdxEtaRaw[]>(env, path, TTL_ETA),
    getCityRouteIndex(env, cityPath).catch((e) => {
      console.error(`[stopETA route index] ${cityPath}:`, (e as Error).message);
      return null;
    }),
  ]);

  return {
    etas: eta.data
      .map((raw) => toStopETA(raw, index?.destByRouteDir))
      .filter((x): x is StopETA => x !== null),
    stale: eta.stale,
    ...(eta.ageSec !== undefined ? { ageSec: eta.ageSec } : {}),
  };
}

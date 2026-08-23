/**
 * Mock 資料：雙北 10 個站點 + 路線 + ETA 產生器。
 * 用途：TDX 人工審核期間，前端可以跑完整 UX。
 *
 * 真 TDX 接上後這整個檔案就不再被呼叫（見 tdx-client.ts）。
 */

import type { BusStop, StopRoute, StopETA, ETAStatus } from "./types.js";

// ──────────────────────────────────────────────────
// 站點
// 涵蓋：東區幹線（忠孝/市府）、中山北路軸線（中山→石牌→天母）、
//       西區（台北車站/公館）、新北（板橋/永和/淡水）
// ──────────────────────────────────────────────────
export const MOCK_STOPS: BusStop[] = [
  // 東區
  { stopId: "TPE-100520", stopNameZh: "忠孝復興站", stopNameEn: "MRT Zhongxiao Fuxing Station", city: "台北市", lat: 25.04151, lon: 121.54365 },
  { stopId: "TPE-100521", stopNameZh: "忠孝敦化站", stopNameEn: "MRT Zhongxiao Dunhua Station", city: "台北市", lat: 25.04163, lon: 121.55139 },
  { stopId: "TPE-100345", stopNameZh: "市政府站", stopNameEn: "MRT Taipei City Hall Station", city: "台北市", lat: 25.04077, lon: 121.56530 },
  { stopId: "TPE-100456", stopNameZh: "國父紀念館站", stopNameEn: "MRT Sun Yat-Sen Memorial Hall", city: "台北市", lat: 25.04082, lon: 121.55985 },
  // 西區 & 中正
  { stopId: "TPE-100099", stopNameZh: "台北車站", stopNameEn: "Taipei Main Station", city: "台北市", lat: 25.04776, lon: 121.51700 },
  { stopId: "TPE-100678", stopNameZh: "公館站", stopNameEn: "MRT Gongguan Station", city: "台北市", lat: 25.01513, lon: 121.53412 },
  // 中山北路軸線（中山 → 圓山 → 劍潭 → 士林 → 芝山 → 石牌 → 天母）
  { stopId: "TPE-100901", stopNameZh: "捷運中山站", stopNameEn: "MRT Zhongshan Station", city: "台北市", lat: 25.05290, lon: 121.52050 },
  { stopId: "TPE-100812", stopNameZh: "中山國小站", stopNameEn: "MRT Zhongshan Elementary School Station", city: "台北市", lat: 25.05909, lon: 121.52943 },
  { stopId: "TPE-100902", stopNameZh: "民權西路站", stopNameEn: "MRT Minquan W. Rd. Station", city: "台北市", lat: 25.06240, lon: 121.51960 },
  { stopId: "TPE-100903", stopNameZh: "圓山站", stopNameEn: "MRT Yuanshan Station", city: "台北市", lat: 25.07170, lon: 121.51990 },
  { stopId: "TPE-100904", stopNameZh: "劍潭捷運站", stopNameEn: "MRT Jiantan Station", city: "台北市", lat: 25.08530, lon: 121.52540 },
  { stopId: "TPE-100910", stopNameZh: "銘傳大學", stopNameEn: "Ming Chuan University", city: "台北市", lat: 25.09720, lon: 121.52470 },
  { stopId: "TPE-100911", stopNameZh: "中山北路六段", stopNameEn: "Sec. 6, Zhongshan N. Rd.", city: "台北市", lat: 25.09870, lon: 121.52590 },
  { stopId: "TPE-100912", stopNameZh: "忠誠路口", stopNameEn: "Zhongcheng Rd. Intersection", city: "台北市", lat: 25.10040, lon: 121.52720 },
  { stopId: "TPE-100905", stopNameZh: "士林捷運站", stopNameEn: "MRT Shilin Station", city: "台北市", lat: 25.09320, lon: 121.52600 },
  { stopId: "TPE-100906", stopNameZh: "芝山捷運站", stopNameEn: "MRT Zhishan Station", city: "台北市", lat: 25.10300, lon: 121.52270 },
  { stopId: "TPE-100908", stopNameZh: "石牌捷運站", stopNameEn: "MRT Shipai Station", city: "台北市", lat: 25.11420, lon: 121.51580 },
  { stopId: "TPE-100913", stopNameZh: "天母棒球場", stopNameEn: "Tianmu Baseball Stadium", city: "台北市", lat: 25.11320, lon: 121.53420 },
  // 新北
  { stopId: "NTP-200012", stopNameZh: "板橋車站", stopNameEn: "Banqiao Station", city: "新北市", lat: 25.01327, lon: 121.46350 },
  { stopId: "NTP-200089", stopNameZh: "永和區公所", stopNameEn: "Yonghe District Office", city: "新北市", lat: 25.00855, lon: 121.51545 },
  { stopId: "NTP-200156", stopNameZh: "淡水捷運站", stopNameEn: "MRT Tamsui Station", city: "新北市", lat: 25.16773, lon: 121.44542 },
];

// ──────────────────────────────────────────────────
// 每個站點經過的路線
// ──────────────────────────────────────────────────
const R = (routeId: string, routeNameZh: string, direction: 0 | 1, destination: string): StopRoute =>
  ({ routeId, routeNameZh, direction, destination });

export const MOCK_ROUTES_AT_STOP: Record<string, StopRoute[]> = {
  "TPE-100520": [
    R("R307", "307", 0, "板橋"),
    R("R307", "307", 1, "西園"),
    R("R212", "212", 0, "北門"),
    R("R-Blue7", "藍7", 0, "松山火車站"),
    R("R-Dunhua", "敦化幹線", 0, "建國北路"),
  ],
  "TPE-100521": [
    R("R235", "235", 0, "中正紀念堂"),
    R("R-Dunhua", "敦化幹線", 0, "建國北路"),
    R("R270", "270", 1, "榮總"),
  ],
  "TPE-100345": [
    R("R306", "306", 0, "東園"),
    R("R小1", "小1", 0, "捷運昆陽站"),
    R("R-Blue5", "藍5", 0, "台北車站"),
  ],
  "TPE-100099": [
    R("R299", "299", 0, "市府轉運站"),
    R("R-Zhongxiao", "忠孝新幹線", 0, "新店"),
    R("R-Chengde", "承德幹線", 0, "民權東路"),
    R("R262", "262", 1, "榮總"),
    R("R295", "295", 0, "捷運劍南路站"),
  ],
  "TPE-100812": [
    R("R-Chengde", "承德幹線", 0, "民權東路"),
    R("R285", "285", 1, "板橋"),
  ],
  "TPE-100456": [
    R("R266", "266", 0, "捷運江子翠站"),
    R("R-Xinyi", "信義幹線", 0, "市府轉運站"),
  ],
  "TPE-100678": [
    R("R30", "30", 0, "龍山寺"),
    R("R253", "253", 1, "動物園"),
    R("R275", "275", 0, "捷運松山站"),
  ],
  "NTP-200012": [
    R("R310", "310", 0, "華江橋"),
    R("R藍22", "藍22", 0, "新埔站"),
    R("R234", "234", 1, "公館"),
  ],
  "NTP-200089": [
    R("R297", "297", 0, "三重"),
    R("R橘2", "橘2", 0, "板橋車站"),
  ],
  "NTP-200156": [
    R("R紅26", "紅26", 0, "漁人碼頭"),
    R("R紅38", "紅38", 0, "新市一路"),
    R("R836", "836", 1, "北海岸"),
  ],
  // ── 中山北路軸線新增站 ──
  "TPE-100901": [
    R("R紅2", "紅2", 0, "捷運劍潭站"),
    R("R247", "247", 0, "文化大學"),
    R("R220", "220", 1, "泰山"),
  ],
  "TPE-100902": [
    R("R紅2", "紅2", 0, "捷運劍潭站"),
    R("R280", "280", 0, "松山機場"),
    R("R298", "298", 1, "捷運芝山站"),
  ],
  "TPE-100903": [
    R("R紅2", "紅2", 0, "捷運劍潭站"),
    R("R280", "280", 0, "松山機場"),
    R("R208", "208", 1, "民生社區"),
  ],
  "TPE-100904": [
    R("R紅3", "紅3", 0, "國立故宮博物院"),
    R("R紅5", "紅5", 0, "陽明山"),
    R("R小18", "小18", 0, "平等里"),
    R("R220", "220", 1, "泰山"),
    R("R小15", "小15", 0, "大崎頭"),
  ],
  "TPE-100905": [
    R("R紅3", "紅3", 0, "國立故宮博物院"),
    R("R285", "285", 1, "市府轉運站"),
    R("R606", "606", 0, "榮總"),
    R("R203", "203", 0, "公館"),
  ],
  "TPE-100910": [
    R("R紅3", "紅3", 0, "國立故宮博物院"),
    R("R606", "606", 0, "榮總"),
    R("R285", "285", 1, "市府轉運站"),
    R("R紅19", "紅19", 0, "捷運劍潭站"),
  ],
  "TPE-100911": [
    R("R紅3", "紅3", 0, "國立故宮博物院"),
    R("R紅19", "紅19", 0, "捷運劍潭站"),
    R("R606", "606", 0, "榮總"),
    R("R224", "224", 1, "台北車站"),
  ],
  "TPE-100912": [
    R("R紅19", "紅19", 0, "捷運劍潭站"),
    R("R224", "224", 1, "台北車站"),
    R("R606", "606", 0, "榮總"),
    R("R288", "288", 0, "天母"),
  ],
  "TPE-100906": [
    R("R606", "606", 0, "榮總"),
    R("R紅12", "紅12", 0, "關渡宮"),
    R("R216", "216", 0, "東園"),
    R("R225", "225", 1, "華江高中"),
  ],
  "TPE-100908": [
    R("R606", "606", 0, "榮總"),
    R("R216", "216", 0, "東園"),
    R("R紅15", "紅15", 0, "忠義"),
    R("R601", "601", 1, "榮總"),
  ],
  "TPE-100913": [
    R("R285", "285", 1, "市府轉運站"),
    R("R606", "606", 0, "榮總"),
    R("R紅12", "紅12", 0, "關渡宮"),
    R("R288", "288", 0, "天母"),
  ],
};

// ──────────────────────────────────────────────────
// 距離計算（Haversine）
// ──────────────────────────────────────────────────
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R_earth = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R_earth * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ──────────────────────────────────────────────────
// Mock ETA 產生器
// 根據 routeId + 分鐘刻度產生穩定雜訊，這樣：
//   - 同一分鐘內多次查詢回傳一致（模擬 TDX cache 行為）
//   - 跨分鐘會變化（模擬班次推進）
// ──────────────────────────────────────────────────
function hash32(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

function etaForRoute(routeId: string, direction: number, stopId: string): { etaSeconds: number | null; status: ETAStatus } {
  const minute = Math.floor(Date.now() / 60_000);
  const seed = hash32(`${routeId}|${direction}|${stopId}|${minute}`);
  const r = (seed % 10000) / 10000;

  // 10% 未發車 / 已停駛
  if (r < 0.1) return { etaSeconds: null, status: "no_service" };
  // 5% 末班車（依然回一個時間）
  if (r < 0.15) return { etaSeconds: 60 + Math.floor(r * 300), status: "last_trip" };
  // 剩下 85% 分配到 arriving / approaching / normal
  const eta = Math.floor(r * 900) + 30;  // 30-930 秒
  let status: ETAStatus = "normal";
  if (eta < 60) status = "arriving";
  else if (eta < 180) status = "approaching";
  return { etaSeconds: eta, status };
}

export function mockETAForStop(stopId: string): StopETA[] {
  const routes = MOCK_ROUTES_AT_STOP[stopId] ?? [];
  return routes.map((r) => {
    const { etaSeconds, status } = etaForRoute(r.routeId, r.direction, stopId);
    return { ...r, etaSeconds, status };
  });
}

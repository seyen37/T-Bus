/**
 * 台灣國定假日 — hardcoded 列表（2026 / 2027）。
 *
 * 為什麼 hardcode 不用 npm 套件或政府 API：
 *   - npm 上的 taiwan-holidays 套件維護不穩、且大多有 2024 後就沒更新
 *   - 政府 data.gov.tw 提供 RDF/CSV 但無 stable JSON endpoint，要 runtime fetch 太重
 *   - 國定假日一年改一次，hardcode 維護成本可接受
 *
 * 維護：每年底（11-12 月）行政院公布隔年行事曆後，把新一年補進 HOLIDAYS_BY_YEAR。
 *
 * 資料來源：行政院人事行政總處公告（https://www.dgpa.gov.tw/）
 */

export interface TaiwanHoliday {
  /** ISO date YYYY-MM-DD（台灣時區） */
  date: string;
  /** 假日名稱 */
  name: string;
  /** 類型：固定/連假/補班/補假 */
  kind: "fixed" | "long" | "makeup-work" | "makeup-holiday";
}

// 行政院 2026 年行事曆（節錄主要國定假日 + 連假）
const HOLIDAYS_2026: TaiwanHoliday[] = [
  { date: "2026-01-01", name: "元旦", kind: "fixed" },
  { date: "2026-02-16", name: "農曆除夕", kind: "long" },
  { date: "2026-02-17", name: "春節", kind: "long" },
  { date: "2026-02-18", name: "春節", kind: "long" },
  { date: "2026-02-19", name: "春節", kind: "long" },
  { date: "2026-02-20", name: "春節彈性放假", kind: "long" },
  { date: "2026-02-28", name: "和平紀念日", kind: "fixed" },
  { date: "2026-04-03", name: "兒童節 / 民族掃墓節彈性放假", kind: "long" },
  { date: "2026-04-04", name: "兒童節", kind: "fixed" },
  { date: "2026-04-05", name: "民族掃墓節", kind: "fixed" },
  { date: "2026-04-06", name: "民族掃墓節補假", kind: "makeup-holiday" },
  { date: "2026-05-01", name: "勞動節（部分行業）", kind: "fixed" },
  { date: "2026-06-19", name: "端午節", kind: "fixed" },
  { date: "2026-09-25", name: "中秋節", kind: "fixed" },
  { date: "2026-10-09", name: "國慶日彈性放假", kind: "long" },
  { date: "2026-10-10", name: "國慶日", kind: "fixed" },
];

// 2027 暫先放主要日期（行政院通常 2026 中發布）
const HOLIDAYS_2027: TaiwanHoliday[] = [
  { date: "2027-01-01", name: "元旦", kind: "fixed" },
  { date: "2027-02-06", name: "農曆除夕（預估）", kind: "long" },
  { date: "2027-02-07", name: "春節（預估）", kind: "long" },
  { date: "2027-02-08", name: "春節（預估）", kind: "long" },
  { date: "2027-02-09", name: "春節（預估）", kind: "long" },
  { date: "2027-02-28", name: "和平紀念日", kind: "fixed" },
  { date: "2027-04-04", name: "兒童節", kind: "fixed" },
  { date: "2027-04-05", name: "民族掃墓節", kind: "fixed" },
  { date: "2027-05-01", name: "勞動節（部分行業）", kind: "fixed" },
  { date: "2027-06-09", name: "端午節（預估）", kind: "fixed" },
  { date: "2027-09-15", name: "中秋節（預估）", kind: "fixed" },
  { date: "2027-10-10", name: "國慶日", kind: "fixed" },
];

const HOLIDAYS_BY_YEAR: Record<number, TaiwanHoliday[]> = {
  2026: HOLIDAYS_2026,
  2027: HOLIDAYS_2027,
};

// 為加速查詢，建一個 Map<dateStr, TaiwanHoliday>
const dateIndex = new Map<string, TaiwanHoliday>();
for (const list of Object.values(HOLIDAYS_BY_YEAR)) {
  for (const h of list) dateIndex.set(h.date, h);
}

/**
 * 把 Date 物件轉成台灣時區的 YYYY-MM-DD 字串（不論 server / browser TZ）。
 */
export function toTaiwanDateStr(date: Date): string {
  // Asia/Taipei is UTC+8, no DST
  return date.toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
}

/**
 * 查詢給定日期是否為國定假日。
 * @param date Date 物件 或 unix seconds
 */
export function getHoliday(date: Date | number): TaiwanHoliday | null {
  const d = typeof date === "number" ? new Date(date * 1000) : date;
  return dateIndex.get(toTaiwanDateStr(d)) ?? null;
}

/** 是否為週末（六、日） */
export function isWeekend(date: Date | number): boolean {
  const d = typeof date === "number" ? new Date(date * 1000) : date;
  // 用 toLocaleDateString 拿到台灣時區的日期再 new Date
  const taipeiDateStr = toTaiwanDateStr(d);
  // 中午 12 點避開時區邊界
  const day = new Date(`${taipeiDateStr}T12:00:00+08:00`).getDay();
  return day === 0 || day === 6;
}

/** 是否為「不上班/不上課」日（國定假日 OR 週末） */
export function isOffDay(date: Date | number): boolean {
  return getHoliday(date) !== null || isWeekend(date);
}


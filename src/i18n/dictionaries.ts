/**
 * i18n 字典 — 通勤模式雙語（zh-TW / en）。
 *
 * 範圍：只涵蓋通勤模式（src/commuter/* 下的元件）
 *      視覺化模式（App.tsx 等）日後再做（範圍大要另外規劃）
 *
 * 慣例：
 *   - key 用 dot.notation：commuter.home.title
 *   - 含參數時用 {placeholder}，呼叫端用 t(key, { placeholder: 'value' })
 *   - 新增字串時兩種語言都要加，缺漏會 fallback 到 zh-TW
 */

export type Locale = "zh-TW" | "en";

export const dictionaries: Record<Locale, Record<string, string>> = {
  "zh-TW": {
    // TopBar
    "topbar.title": "通勤模式",
    "topbar.subtitle": "雙北公車即時資訊 · MVP α",
    "topbar.back": "← 3D 視覺化",
    "topbar.lang_switch": "EN",

    // Home — Holiday badge
    "home.holiday.title": "今天是「{name}」",
    "home.weekend.title": "今天是週末",
    "home.holiday.hint": "假日班次通常較少，提早查詢避免等不到車",

    // Home — sections
    "home.search.heading": "搜尋：「{q}」",
    "home.search.empty": "找不到符合「{q}」的站牌",
    "home.search.empty_hint": "mock 資料僅雙北 20 站，試試「忠孝」「板橋」「劍潭」",
    "home.nearby.heading": "📍 附近站點",
    "home.nearby.searching": "搜尋附近站點中…",
    "home.nearby.expanded": "📐 {primary}m 內無站點，已擴大到 {fallback} km",
    "home.nearby.empty": "附近 {km} km 仍無站點",
    "home.nearby.empty_hint": "mock 資料僅涵蓋雙北；TDX 接上後全台都有覆蓋",
    "home.favorites.empty_cta": "點站名旁的 ☆ 可加入我的最愛，下次打開直接看",
    "home.idle.try": "或直接試試",

    // SearchBar
    "search.placeholder": "搜尋站牌名稱…",
    "search.clear": "清除搜尋",

    // StopList
    "list.empty": "沒有站點",
    "list.fav.add": "加入收藏",
    "list.fav.remove": "取消收藏",
    "list.routes_more": "+{count}",
    "list.no_eta": "目前無即將到站車次",

    // StopDetailCard
    "detail.back": "← 返回搜尋",
    "detail.loading": "載入站點資訊…",
    "detail.notfound": "找不到站牌 {id}",
    "detail.refreshing": "刷新中 · ",
    "detail.routes_count": "{count} 條路線",
    "detail.updated_at": "更新於 {time}",
    "detail.toward": "往 {dest}",
    "detail.last_trip": "末班車",
    "detail.status.arriving": "進站中",
    "detail.status.no_service": "未發車",
    "detail.status.minutes": "{min} 分鐘",
    "detail.status.last_min": "末班 · {min} 分",

    // FavoriteStopsSection
    "fav.heading": "★ 我的最愛",
    "fav.loading": "載入收藏中…",
    "fav.fail": "收藏暫時無法載入",

    // MiniMap
    "map.relocate": "回到我的位置",

    // LocationChip（取代 LocationPrompt）
    "geo.chip.idle": "使用定位",
    "geo.chip.success_hint": "更新我的位置",

    // LocationPrompt（legacy，若 StopDetailPage 未來用到保留）
    "geo.success_meta": "📍 {lat}, {lon} · ±{accuracy}m",
    "geo.relocate": "重新定位",
    "geo.error_title": "⚠️ 無法取得位置",
    "geo.retry": "重試",
    "geo.cta": "📍 使用我的位置找附近站點",
    "geo.locating": "定位中…",

    // ErrorCard
    "error.network.title": "無法連線到伺服器",
    "error.notfound.title": "找不到資料",
    "error.server.title": "伺服器錯誤",
    "error.unknown.title": "發生未預期錯誤",
    "error.retry": "↻ 重試",
  },
  en: {
    // TopBar
    "topbar.title": "Commuter",
    "topbar.subtitle": "Taipei bus realtime · MVP α",
    "topbar.back": "← 3D View",
    "topbar.lang_switch": "中",

    // Home — Holiday badge
    "home.holiday.title": "Today is {name}",
    "home.weekend.title": "It's the weekend",
    "home.holiday.hint": "Buses often run less frequently — check ahead",

    // Home — sections
    "home.search.heading": "Search: \"{q}\"",
    "home.search.empty": "No stops match \"{q}\"",
    "home.search.empty_hint": "Mock data is 20 Taipei stops. Try \"Zhongxiao\", \"Banqiao\", \"Jiantan\"",
    "home.nearby.heading": "📍 Nearby Stops",
    "home.nearby.searching": "Searching nearby stops…",
    "home.nearby.expanded": "📐 No stops within {primary}m, expanded to {fallback} km",
    "home.nearby.empty": "No stops within {km} km",
    "home.nearby.empty_hint": "Mock covers Taipei area only; TDX hookup will cover all of Taiwan",
    "home.favorites.empty_cta": "Tap ☆ next to a stop to add it to favorites",
    "home.idle.try": "Or try",

    // SearchBar
    "search.placeholder": "Search stop name…",
    "search.clear": "Clear",

    // StopList
    "list.empty": "No stops",
    "list.fav.add": "Add to favorites",
    "list.fav.remove": "Remove from favorites",
    "list.routes_more": "+{count}",
    "list.no_eta": "No upcoming arrivals",

    // StopDetailCard
    "detail.back": "← Back",
    "detail.loading": "Loading stop…",
    "detail.notfound": "Stop {id} not found",
    "detail.refreshing": "Refreshing · ",
    "detail.routes_count": "{count} routes",
    "detail.updated_at": "Updated {time}",
    "detail.toward": "To {dest}",
    "detail.last_trip": "Last trip",
    "detail.status.arriving": "Arriving",
    "detail.status.no_service": "No service",
    "detail.status.minutes": "{min} min",
    "detail.status.last_min": "Last · {min} min",

    // FavoriteStopsSection
    "fav.heading": "★ Favorites",
    "fav.loading": "Loading favorites…",
    "fav.fail": "Favorites unavailable",

    // MiniMap
    "map.relocate": "Recenter on me",

    // LocationChip (replaces LocationPrompt in header)
    "geo.chip.idle": "Use my location",
    "geo.chip.success_hint": "Update my location",

    // LocationPrompt (legacy)
    "geo.success_meta": "📍 {lat}, {lon} · ±{accuracy}m",
    "geo.relocate": "Recenter",
    "geo.error_title": "⚠️ Cannot get location",
    "geo.retry": "Retry",
    "geo.cta": "📍 Use my location for nearby stops",
    "geo.locating": "Locating…",

    // ErrorCard
    "error.network.title": "Cannot reach server",
    "error.notfound.title": "Not found",
    "error.server.title": "Server error",
    "error.unknown.title": "Unexpected error",
    "error.retry": "↻ Retry",
  },
};

# Commuter Mode — 整合規格文件

> 靈感來源：馬來西亞 [jomjalan.pages.dev](https://jomjalan.pages.dev/)（GTFS 巴士通勤工具）
> 目標：在 Mini Taiwan Pulse 內嵌一個**通勤族實用工具**子產品，沿用 TDX 資料來源與既有技術棧。
> 狀態：**SPEC DRAFT** — 待使用者拍板決策點後進入 IMPLEMENTATION。

---

## 0. TL;DR

現有 Mini Taiwan Pulse 是**觀察者導向的 3D 視覺化**；Commuter Mode 是**通勤族導向的 2D 實用工具**。兩者共存於同一 repo，透過 React Router 分家：

| Route | 產品 | UI 形式 |
|---|---|---|
| `/` | Mini Taiwan Pulse（原本的） | Mapbox 3D + Three.js 圖層疊加 |
| `/commuter` | Commuter Mode（新增） | 清單、卡片、倒數計時 |

共用：TDX 資料來源、Supabase（如果選完整路線）、Mapbox token、CLAUDE.md 開發規則。

---

## 1. 功能範圍（MVP + v2）

### MVP（第一批上線）

| # | 功能 | 描述 |
|---|---|---|
| 1 | 🔍 附近站點搜尋 | `navigator.geolocation` → H3 rings 查詢 500m 內站點，依距離排序 |
| 2 | ⌨️ 站點名稱搜尋 | 文字輸入，模糊比對 `stop_name_zh` / `stop_name_en` |
| 3 | ⏱️ 即時倒數 | 單站所有路線的 ETA 卡片，每 10 秒刷新 |
| 4 | ⭐ 收藏站點 | 存 `localStorage`，打開 `/commuter` 優先顯示收藏 |
| 5 | 📱 PWA 殼 | 加到主畫面、離線可看上次查詢結果 |

### v2（MVP 穩定後）

| # | 功能 | 技術難點 |
|---|---|---|
| 6 | 🟠 末班車前 60 分鐘推播 | Web Push VAPID + pg_cron / Worker Cron |
| 7 | 🟡 Bus Vibe Check | 匿名回報防濫用、時間加權衰減 |
| 8 | 📡 Live 雷達 | 複用現有公車 GPS 資料，改 2D Mapbox 呈現 |
| 9 | 🔗 一鍵分享站點 | Deep link + Open Graph preview |
| 10 | 🚩 匿名回饋 | 簡單表單 → Supabase / Worker |

---

## 2. 技術路線選擇（❗ 決策點 1）

### 路線 α：TDX Proxy 輕量路線（**推薦 MVP**）

```
[使用者] → [前端 /commuter] → [Cloudflare Worker (TDX proxy)] → [TDX API]
                ↓
         [localStorage] ←收藏
```

- 不建 Supabase、不存 DB
- Cloudflare Worker 管 TDX OAuth2、token refresh、rate limit、response cache（15 秒）
- 前端每次查詢 → Worker → TDX → 回
- 收藏純 localStorage

**優點**：0 資料庫成本、部署超快、一週內可 MVP 上線
**缺點**：Vibe Check、末班車推播做不了（沒有後端狀態）→ 留給路線 β 升級

### 路線 β：完整 Supabase 架構（**對應原專案風格**）

```
[TDX API] → [pg_cron worker] → [realtime.bus_eta 時序表]
                                       ↓
[使用者] → [前端 /commuter] → [public.get_eta_for_stop RPC]
                ↓
         [Supabase auth / vibe reports table]
```

- 按原專案 `CLAUDE.md` 規則：realtime / reference / spatial / public schema 分工、pre-aggregate、loadingRegistry
- 支援 Vibe Check、末班車推播、分享
- 需要自建 Supabase 專案（免費方案夠）

**優點**：v2 功能都能直接實作、符合原專案架構
**缺點**：前置工作多（Supabase 建 schema、寫 migration、pg_cron 設定）

### 建議

**先走 α 做 MVP，v2 時再遷移到 β。** 理由：
- MVP 先證明有人用，再投資後端
- α 的前端程式碼是 β 的子集，不浪費
- 遷移時只要把 `fetchETA()` 從打 Worker 改成打 Supabase RPC

---

## 3. 檔案結構變更

```
mini-taiwan-pulse/
├── src/
│   ├── App.tsx                         # ⚠️ 改為 Router 入口
│   ├── pages/                          # 🆕
│   │   ├── VisualizationApp.tsx        # 原本 App.tsx 的內容搬進來
│   │   └── CommuterApp.tsx             # 通勤模式主頁
│   ├── commuter/                       # 🆕 通勤模式專屬目錄
│   │   ├── components/
│   │   │   ├── StopSearchBar.tsx
│   │   │   ├── NearbyStopsList.tsx
│   │   │   ├── StopDetailCard.tsx      # 倒數 + 路線
│   │   │   ├── FavoriteStops.tsx
│   │   │   └── CommuterTopBar.tsx      # 頂欄 + 切回 3D 視覺化按鈕
│   │   ├── hooks/
│   │   │   ├── useGeolocation.ts
│   │   │   ├── useNearbyStops.ts
│   │   │   ├── useStopRealtime.ts      # poll ETA
│   │   │   └── useFavorites.ts         # localStorage 封裝
│   │   ├── data/
│   │   │   ├── tdxClient.ts            # 路線 α：打 Worker proxy
│   │   │   └── busStopIndex.ts         # 站點索引（含 H3）
│   │   └── types.ts
│   ├── components/
│   │   └── ModeEntryButton.tsx         # 🆕 在視覺化 UI 頂欄加入口：「🚌 通勤」
│   └── ... (其餘原有檔案不動)
├── scripts/
│   └── fetch/
│       ├── fetch-bus-stops.ts          # 🆕 從 TDX 抓站點（靜態資料）
│       └── fetch-bus-routes.ts         # 🆕 抓路線
├── cloudflare-worker/                  # 🆕 路線 α 專用
│   ├── src/
│   │   └── index.ts                    # TDX proxy + cache
│   └── wrangler.toml
└── docs/
    └── commuter-mode-spec.md           # ← 本文件
```

**原則**：通勤模式的程式碼全集中在 `src/commuter/` 底下，原專案 `src/components/`、`src/data/`、`src/hooks/` 保持乾淨。

---

## 4. 路由設計

### 4.1 依賴新增

```json
{
  "dependencies": {
    "react-router-dom": "^7.1.0"     // React 19 相容
  }
}
```

PWA 殼：
```json
{
  "devDependencies": {
    "vite-plugin-pwa": "^0.21.0",
    "workbox-window": "^7.3.0"
  }
}
```

### 4.2 App.tsx 改造

```tsx
// src/App.tsx
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { VisualizationApp } from './pages/VisualizationApp';
import { CommuterApp } from './pages/CommuterApp';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<VisualizationApp />} />
        <Route path="/commuter/*" element={<CommuterApp />} />
      </Routes>
    </BrowserRouter>
  );
}
```

### 4.3 視覺化 → 通勤模式入口

在現有視覺化 UI 頂欄（推測在 `src/components/LayerSidebar.tsx` 附近）加一個按鈕，點擊後 `navigate('/commuter')`。採最小侵入設計：獨立小元件 `ModeEntryButton.tsx`，不動原有佈局。

---

## 5. 資料來源契約

### 5.1 TDX API 使用範圍

| TDX Endpoint | 用途 | 更新頻率 |
|---|---|---|
| `Bus_StopOfRoute` | 站點列表（每路線的站序） | daily |
| `Bus_Stop1` | 站點主表（lat/lon/name） | daily |
| `Bus_Route1` | 路線主表 | daily |
| `Bus_EstimatedTimeOfArrival1` | 即時到站 | 每 15 秒 |
| `Bus_RealTimeByFrequency1` | 即時 GPS（v2 Live 雷達） | 每 15 秒 |

MVP 城市：**雙北（台北市 + 新北市）**，後續可加桃園、台中、高雄。

> ❗ 決策點 2：**MVP 目標城市** — 只先雙北，還是全台？只雙北可以減 80% 靜態資料，ETA 查詢也更快。

### 5.2 前端查詢契約（路線 α）

```typescript
// src/commuter/data/tdxClient.ts
interface TdxClient {
  searchNearbyStops(lat: number, lon: number, radiusM: number): Promise<BusStop[]>;
  searchStopsByName(keyword: string): Promise<BusStop[]>;
  getETAForStop(stopId: string): Promise<StopETA[]>;
  getStopDetail(stopId: string): Promise<BusStopDetail>;
}

interface BusStop {
  stopId: string;
  stopNameZh: string;
  stopNameEn: string;
  city: string;
  lat: number;
  lon: number;
  distanceM?: number;  // searchNearbyStops 才有
}

interface StopETA {
  routeId: string;
  routeNameZh: string;
  direction: 0 | 1;
  destination: string;
  etaSeconds: number | null;   // null = 未發車 / 末班已過
  plateNumber?: string;
  status: 'arriving' | 'approaching' | 'normal' | 'last_trip' | 'no_service';
}
```

### 5.3 Cloudflare Worker 路由（路線 α）

```
GET /commuter-api/nearby?lat=25.04&lon=121.56&radius=500
GET /commuter-api/search?q=忠孝
GET /commuter-api/eta?stop_id=100520
GET /commuter-api/stop/100520
```

Worker 負責：
1. TDX OAuth2（client_credentials）token 取得 + 自動 refresh
2. Response cache（KV，TTL：nearby/search = 1 day，eta = 15 秒）
3. CORS header
4. Rate limit（每 IP 每分鐘 60 次）

Secret：`TDX_CLIENT_ID` / `TDX_CLIENT_SECRET` 放 Worker 環境變數。

---

## 6. UI 設計（低保真）

```
┌─────────────────────────────────────┐
│ 🚌 通勤模式              ← 切回 3D │ ← CommuterTopBar
├─────────────────────────────────────┤
│ 🔍 [搜尋站牌名稱...         ]       │ ← StopSearchBar
├─────────────────────────────────────┤
│ ⭐ 我的最愛                          │
│ ┌───────────────────────────────┐  │
│ │ 忠孝復興（台北市）              │  │
│ │ 307 往板橋     ▸ 3 分鐘        │  │ ← StopDetailCard
│ │ 212 往北門     ▸ 8 分鐘        │  │
│ │ 藍 7 往南港    ▸ 未發車         │  │
│ └───────────────────────────────┘  │
│                                     │
│ 📍 附近站點                          │
│ ┌───────────────────────────────┐  │
│ │ 忠孝敦化（120m）     [＋收藏]  │  │
│ │ 敦化南路（180m）     [＋收藏]  │  │
│ │ 國泰醫院（320m）     [＋收藏]  │  │
│ └───────────────────────────────┘  │
└─────────────────────────────────────┘
```

配色與現有視覺化專案一致（深色底 + 強調色），但**避免 3D 地圖、避免圖層 toggle**。通勤模式就是清單和卡片，追求操作快、資訊密度高、手機優先。

---

## 7. 遵守 CLAUDE.md 既有規則

| 規則 | 通勤模式怎麼套 |
|---|---|
| TypeScript strict | `npx tsc -b` commit 前必跑 |
| 資料來源分工 | 路線 β 時：`reference.bus_stops` / `realtime.bus_eta` / `public.*` RPC；路線 α 暫不適用 |
| Loading UI 強制 | 新增 `src/commuter/ui/LoadingCard.tsx`，每個 `useXxx` hook 呼叫 `loadingRegistry.start/complete` |
| Pre-aggregate | 路線 β 時：`get_eta_for_stop` RPC 內部用 DISTINCT ON 只取最新快照，< 50ms |
| 新增 Layer 七步驟 | **不適用**（通勤模式不是 Mapbox layer） |

---

## 8. 里程碑與時程估計

### MVP（路線 α，6 個工作天）

| Day | 任務 | 驗收 |
|---|---|---|
| 1 | Router 拆分、`CommuterApp` 骨架、頂欄切換按鈕 | `/commuter` 可以打開並切回 `/` |
| 2 | Cloudflare Worker `nearby` + `search` endpoint、部署 | `curl` 打 Worker 有回 JSON |
| 3 | `useGeolocation` + `NearbyStopsList`、UI 打通 | 手機上開 `/commuter` 看到附近站點 |
| 4 | `useStopRealtime` + `StopDetailCard` + 倒數計時 | 看到真實 ETA，每 10 秒刷新 |
| 5 | `useFavorites` + `FavoriteStops`、PWA 殼 | 可加到主畫面、離線看最後快照 |
| 6 | 手機測試、修 bug、Lighthouse 跑過、部署 | 通勤者可日常使用 |

### v2（路線 β，額外 8-10 天）

| 階段 | 任務 |
|---|---|
| Supabase 建置 | 建免費 project、寫 migration（3 schema + 4 table + 5 RPC）|
| 資料落地 | `fetch-bus-stops.ts` 一次性匯入、pg_cron 每 15 秒抓 ETA |
| Vibe Check | 新增 `bus_vibe_reports` 表 + rate limit Edge Function |
| 末班車推播 | Web Push VAPID + pg_cron 檢查末班車 |
| Live 雷達 | 2D Mapbox 地圖顯示公車 GPS（改寫現有 CustomLayer）|

---

## 9. 風險與未解決

| 風險 | 影響 | 緩解 |
|---|---|---|
| TDX API 限流（公司 10k/day、個人 2k/day）| MVP 後期可能觸頂 | Worker KV 快取 15 秒，節省 >90% 呼叫 |
| 手機瀏覽器地理定位需 HTTPS | localhost dev 可用，IP 不行 | Vite dev server 配 HTTPS 或用 `127.0.0.1` |
| Vibe Check 惡意刷票 | v2 問題 | 留到 v2 設計 rate limit + IP/UA hash + 時間衰減 |
| PWA 推播在 iOS 需 Safari 16.4+ 且已加到主畫面 | 末班車推播不普及 | v2 時 fallback 到 LINE Notify 或電子郵件 |

---

## 10. 決策點清單（等待使用者回答）

| # | 決策 | 選項 |
|---|---|---|
| 1 | 技術路線 | α（TDX Proxy 輕量）/ β（完整 Supabase）/ 先 α 再 β |
| 2 | MVP 目標城市 | 只雙北 / 雙北+桃園 / 全台 |
| 3 | Cloudflare Worker 部署 | 你有 Cloudflare 帳號嗎？沒有我給你註冊步驟 |
| 4 | TDX 帳號 | 你有註冊 TDX 嗎？沒有我給你註冊步驟 |
| 5 | Tokens.txt 處理 | 現在就刪 / 保留（我會加進 .gitignore 保險）|

---

## 11. 開工前檢查清單

確認上述決策後，我會：

1. 刪掉 repo 根目錄的 `Tokens.txt`，把 `/sessions/.../Tokens.txt` 這條線清掉（如果你選「現在就刪」）
2. 安裝 `react-router-dom@7` + `vite-plugin-pwa`
3. 建立 `src/pages/` 與 `src/commuter/` 骨架
4. 依 Day 1 里程碑實作 Router 拆分
5. 每個 Day 結束我會跑 `npx tsc -b` 和手動驗證，沒通過不往下走

---

**本文件狀態**：SPEC DRAFT v1 · 2026-04-18
**下一步**：使用者回答第 10 節的決策點 → 本文件進入 APPROVED 狀態 → 開始 Day 1 實作

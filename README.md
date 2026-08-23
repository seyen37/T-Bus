# T-Bus

> 台灣公車即時查詢 — TDX 資料 + Mapbox 地圖 + 附近站牌 + 我的最愛

從 [Mini Taiwan Pulse](https://github.com/seyen37/Mini-Taiwan) 分割出來的通勤模式獨立專案（2026-07 fork）。專注做「一件事、做到位」：讓您快速查到附近公車站牌與到站時間。

## 為什麼分家

Mini Taiwan Pulse 走的是「3D 視覺化 + 教育展示」路線，需要 Three.js / Deck.gl 等重型 3D 渲染。
T-Bus 走的是「日常通勤實用」路線，需要 mobile-first、快速載入、即時 ETA 精準。
兩者的技術棧、UX 目標、部署節奏差異太大，合在同一個 repo 拖慢彼此發展。

## 核心功能

| 功能 | 說明 |
|------|------|
| 📍 附近站牌 | HTML5 Geolocation 抓當前位置、TDX Bus API 查 500m 內站牌（自動 fallback 到 5km）|
| 🚌 即時 ETA | 每 10 秒 poll TDX、顯示未來 3 條路線的到站時刻（進站中 / 3 分 / 8 分…）|
| 🗺️ 迷你 Mapbox 地圖 | 使用者位置為中心、站牌帶編號 marker、點擊直接跳詳情頁 |
| 🔍 站名搜尋 | 6 直轄市站牌名 substring 搜尋、debounce 300ms |
| ⭐ 我的最愛 | 站牌 favorite、localStorage 持久化 |
| 📅 假日 badge | 台灣國定假日 + 週末提示班次可能較少 |
| 🌐 雙語 | zh-TW 台灣正體中文 + English |

## 技術架構

- **前端**：React 19 + Vite 6 + React Router 7 + Mapbox GL 3
- **後端**：Cloudflare Worker（`cloudflare-worker/`）— TDX API OAuth2 proxy + 15s ETA cache + memory-based dedup
- **資料源**：TDX 運輸資料流通服務 [tdx.transportdata.tw](https://tdx.transportdata.tw/)（個人會員免費、**每分鐘 5 次**；商用會員價格另計）
- **地圖**：Mapbox GL JS 3（免費方案 100k 請求/月，`.env` VITE_MAPBOX_TOKEN）

## Quick Start

### 前置需求

- Node.js 20+
- Mapbox access token（免費申請）
- TDX credentials（免費申請）

### 設定步驟

```bash
# 1. Clone
git clone https://github.com/seyen37/T-Bus.git
cd T-Bus

# 2. 前端依賴
npm install

# 3. Cloudflare Worker 依賴
npm --prefix cloudflare-worker install

# 4. 環境變數
cp .env.example .env
# 編輯 .env 填入 VITE_MAPBOX_TOKEN

# TDX credentials 放 cloudflare-worker/.dev.vars（不放專案根 .env）
echo "TDX_CLIENT_ID=your_id_here" > cloudflare-worker/.dev.vars
echo "TDX_CLIENT_SECRET=your_secret_here" >> cloudflare-worker/.dev.vars

# 5. 一起跑（前端 + Worker）
npm run dev:all
```

前端會在 [http://localhost:3721](http://localhost:3721/) 、Worker 會在 [http://localhost:8787](http://localhost:8787/) 、Vite proxy 會把 `/commuter-api/*` 導到 Worker。

### 沒有 TDX credentials 也可以先跑

`cloudflare-worker/src/mock-data.ts` 有雙北 20 個模擬站牌、無 TDX credentials 時自動 fallback、UI 標示「mock」。

## 路由

```
/               → 首頁：搜尋 + 附近站牌 + 我的最愛
/stop/:stopId   → 站牌詳情：即時 ETA、所有經過路線、加入最愛
```

## 資料源與 API

Worker endpoint：

| Endpoint | 用途 |
|----------|------|
| `GET /commuter-api/nearby?lat=&lon=&radius=` | 附近站牌 + 每站路線 + 每站下一班 ETA |
| `GET /commuter-api/search?q=` | 站牌名關鍵字搜尋 |
| `GET /commuter-api/stop/:stopId` | 單站詳情（含所有路線）|
| `GET /commuter-api/eta/:stopId` | 單站即時 ETA |

Worker 對 TDX 端已內建 20s ETA cache + 24h 靜態資料 KV 快取。

> ⚠️ TDX 個人會員的真實限制是**每分鐘 5 次**（2026-08-20 實測，response header 的
> `x-ratelimit-limit-minute: 5`），不是本文件先前寫的「50 req/hour」。
> 總量其實寬得多（5 × 60 = 300/hr），但任何 60 秒視窗內只能打 5 次，所以併發特別危險。
> cron 預熱會讀取剩餘額度主動讓路給使用者的即時查詢。詳見 `docs/` 與 `scripts/tdx-ratelimit-probe.mjs`。

## 差異化：跟 Google Maps 有什麼不一樣

- **深耕台灣資料**：TDX 官方 API、資料來源清楚可追
- **附近站牌 rank**：橘色數字 marker（1 = 最近）直接對應列表卡片
- **同物理位置合併**：TDX 對同一根招牌可能有多個 StopUID、T-Bus 自動合併為單一卡片
- **無廣告、無登入**：只做查詢、不追蹤
- **開源可 fork**：MIT 授權、您可以做自己的版本

## Roadmap

短期（Q3 2026）：完成 6 直轄市涵蓋、離線 favorite、TDX 商用會員評估
中期（Q4 2026 - Q1 2027）：客運 / 公共自行車圖層、iOS PWA 加強、教育場景 pilot
長期：詳見 [`docs/STRATEGIC_PLAN.md`](docs/STRATEGIC_PLAN.md)

## 對位專案

- **[Mini Taiwan Pulse](https://github.com/seyen37/Mini-Taiwan)** — 3D 視覺化資料脈動、Analytics、教育展示（本專案的姊妹專案）
- 本專案的通勤模式原本內建於 Mini Taiwan Pulse、2026-07 拆分獨立、Mini Taiwan Pulse 端不再維護通勤路徑

## 授權

MIT License — 詳見 [LICENSE](LICENSE)

## 資料源致謝

- **TDX 運輸資料流通服務**（交通部）— 公車站牌、路線、ETA
- **Mapbox GL JS** — 地圖底圖
- **kiang/taiwan_basecode**（可能用到）— 台灣行政區資料

## 貢獻

目前為個人 side project 早期階段、暫不接受 PR。歡迎開 Issue 討論想法。
2027 開源社群正式啟動後再開放（見 STRATEGIC_PLAN Phase 3）。

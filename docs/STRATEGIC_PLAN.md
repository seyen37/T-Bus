# T-Bus — 整體策略規劃 2026-07-05（0-12 月）

> **文件性質**：T-Bus 專案的中期（0-12 月）技術與產品 roadmap。首版。
> **對位姊妹專案**：[Mini Taiwan Pulse STRATEGIC_PLAN](https://github.com/seyen37/Mini-Taiwan/blob/master/docs/STRATEGIC_PLAN_2026-06-03.md)（3D 視覺化路線）。

---

## 0. 執行摘要

**T-Bus 一句話定位**：讓台灣人快速查到附近公車、離站時刻的實用工具、mobile-first、無廣告。

**分家背景**：2026-07 從 Mini Taiwan Pulse 分割出來。原本內建於 fork 專案中的通勤模式已達 30+ 檔案、17 個 hooks / components、獨立 Cloudflare Worker、跟主專案的「3D 視覺化」路線分歧太大。分家後兩專案各自專注、發展節奏獨立。

**4 條策略主軸（0-12 月）**：
1. **實用度優先於視覺**：功能極簡但打中日常通勤痛點；不追 3D 效果、不追動畫
2. **TDX 資料源紀律**：以 TDX 官方 API 為唯一資料源、mock 只在無 credentials 時 fallback
3. **Mobile-first UX**：所有 UI 決策先問「iPhone SE / Android 中低端能不能舒服用」
4. **獨立部署與商業化準備**：不預設商業化、但架構允許未來上 Cloudflare Pages + Workers 商用 tier

**時程總覽**：
- Q3 2026（0-3 月）：站在肩上、完成 6 直轄市涵蓋、修 tech debt
- Q4 2026（3-6 月）：客運 + 公共自行車 + iOS PWA 加強
- Q1-Q2 2027（6-12 月）：教育場景 pilot、離線最愛、TDX 商用會員評估

---

## 1. 現況盤點（首版）

### 1.1 功能矩陣

| 功能 | 狀態 | 備註 |
|------|------|------|
| 附近站牌（500m / 5km fallback）| ✅ | HTML5 Geolocation + TDX bbox filter |
| 迷你 Mapbox 地圖 | ✅ | rank number marker + fitBounds |
| 站牌搜尋 | ✅ | 6 直轄市、substring、debounce 300ms |
| 即時 ETA（10 秒 poll）| ✅ | Worker cache 15s + retry |
| 站牌詳情頁（所有路線）| ✅ | 4 種 status（進站/接近/正常/末班/停駛）|
| 我的最愛 | ✅ | localStorage、無雲端同步 |
| 假日 badge | ✅ | 台灣國定假日 + 週末 |
| 雙語 zh-TW / en | ✅ | Context-based i18n |
| 同物理位置合併 | ✅ | 同名 + 同向 + 同址 |
| Rank number map ↔ list | ✅ | 橘色徽章 1-N 對應 |

### 1.2 技術棧

- **前端**：React 19 + Vite 6 + React Router 7 + Mapbox GL 3.9
- **後端**：Cloudflare Worker（wrangler 3）+ TDX OAuth2 client_credentials grant
- **依賴**：13 個（vs mini-taiwan-pulse 40+，精簡 65%）
- **測試**：目前無、需補 unit test（Vitest）與 integration test

### 1.3 部署（尚未上線）

- 前端候選：Cloudflare Pages / Vercel / Netlify（暫定 CF Pages 跟 Worker 同平台）
- Worker：`wrangler deploy` 到 Cloudflare（免費方案 100k req/day）
- Domain 候選：`t-bus.tw` / `tbus.tw` / `bus.seyen37.tw`（未定）

---

## 2. 專案負債（分家後盤點）

### 2.1 資料 / API 依賴

- **TDX 個人會員 50 req/hour**：目前唯一 blocker、超過 3 個並行使用者就會撞 429
- **6 直轄市外覆蓋不足**：其他 16 縣市未做 fan-out（原本 mini-taiwan-pulse 版本已內建 citiesNear 但只涵蓋主要）
- **無離線能力**：完全依賴 Worker + TDX 即時、飛航模式無法用

### 2.2 UX / 功能

- **無路線視覺化**：只有站牌、看不到公車路線 polyline
- **無到站通知**：使用者只能自己看畫面、無 push notification
- **無多站牌一覽**：例如上下班會用的 2-3 站無法同一頁看

### 2.3 產品面

- **無使用者 metrics**：完全不知道有人在用、用多久、卡在哪
- **無 error tracking**：Worker 或前端 error 都沒集中收集

---

## 3. 核心價值主張

### 3.1 差異化定位

| 現有產品 | 焦點 | T-Bus 差異 |
|---------|------|-----------|
| Google Maps | 全能導航 | T-Bus **只**做公車查詢、更輕、更快、mobile-first |
| 台北等公車 App | 台北市限定 | T-Bus 6 直轄市 fan-out（未來 22 縣市）|
| Bus+ / BusTracker | 商業產品 | T-Bus 開源、無廣告、無登入、無追蹤 |
| TDX 官方查詢介面 | 資料直出、無 UX | T-Bus 針對使用者體驗優化 |

### 3.2 三種使用場景

- **場景 A — 上下班等公車**（日 use case、單站）：一鍵 favorite 上班站 + 家附近站
- **場景 B — 出差 / 觀光 陌生地點**（週 use case、附近搜尋）：GPS + 附近站牌 + 地圖
- **場景 C — 帶朋友 / 家人查路線**（月 use case、搜尋）：站名搜尋、直接分享 URL

### 3.3 目標受眾（優先序）

1. **原本已用 Google Maps 但覺得公車頁太複雜的通勤族**（主受眾）
2. **不會用智慧型手機的長輩**（UI 需大字、少互動 — 尚未做）
3. **開發者 / 資料愛好者**（開源、可 fork）

> **Private note（本 doc 開放、不放）**：目前只有 seyen37 自己在 dogfooding，實際受眾假設待 6 個月後驗證。

---

## 4. Roadmap Phase 1-3

### 4.1 Phase 1：Q3 2026（0-3 月）— 站穩 + 部署上線

**核心目標**：從「本機能跑」→「線上實際有 URL、朋友能連」

**里程碑 M1.1**（週 1-2）：整理分家的殘留
- README / STRATEGIC_PLAN / LICENSE 上到位
- typecheck + lint 全綠
- 補基本 unit test（mergeStops、pickUpcomingETAs 核心 lib）

**里程碑 M1.2**（週 3-6）：獨立部署上線
- Cloudflare Worker 部署（`wrangler deploy`）
- Cloudflare Pages 部署前端
- Domain 綁定（`t-bus.tw` 或 sub-domain）
- HTTPS + CORS 全通

**里程碑 M1.3**（週 7-12）：涵蓋 6 直轄市 → 22 縣市
- 擴 citiesNear 邏輯到全台
- 縣市座標範圍表補齊
- 測試各縣市 sample 站
- 補足 mock-data 對應（無 TDX creds 時亦可 preview）

### 4.2 Phase 2：Q4 2026（3-6 月）— 深化與擴展

**里程碑 M2.1**（週 13-18）：客運 + 公共自行車 layer
- 客運（intercity bus）加入搜尋範圍
- 公共自行車（YouBike）站點加入附近查詢
- 三種交通方式共用同一 UI pattern

**里程碑 M2.2**（週 19-24）：iOS PWA 強化
- Manifest + Service Worker 讓 iOS 可 add to home screen
- Splash screen + 圖示套 Apple guidelines
- Safari `viewport-fit=cover` 全螢幕

**里程碑 M2.3**（週 25-26）：TDX 商用會員評估
- 個人會員 50 req/hour vs 商用會員費用調查
- 若使用者 > 10 人 / 日 → 評估申請商用會員
- 若 < 10 人 / 日 → 繼續個人會員 + Worker cache 節流

### 4.3 Phase 3：Q1-Q2 2027（6-12 月）— 場景化與社群

**里程碑 M3.1**（月 7-9）：教育場景 pilot
- 找 1 個學校教師合作（可與 mini-taiwan-pulse 教育 pilot 共用資源）
- 課程主題：「社區公車 vs 城際公車生態」
- 產出教材 + embed mode（iframe 到教材網站）

**里程碑 M3.2**（月 10-11）：離線 favorite
- localStorage 已做、但無 IndexedDB 存路線快取
- 目標：飛航模式下、favorite 站牌的最近一次 ETA snapshot 可讀
- 需 Service Worker 加寬 offline 策略

**里程碑 M3.3**（月 12）：開源社群啟動
- CONTRIBUTING.md
- Good first issues 開 3-5 個
- GitHub Actions CI
- 開放外部 PR

---

## 5. 策略主軸

### 5.1 主軸 1：實用度優先於視覺

- **Why**：Google Maps 已把炫技做完、T-Bus 不需追平
- **What**：任何新功能先問「這解決了什麼場景」；空有視覺不加分
- **How**：UX 決策走「掃視 → 決策 → 動作」三步，任一步 > 3 秒就砍
- **反例警戒**：不做 3D flyover / 不做動畫過場 / 不做花俏 skeleton

### 5.2 主軸 2：TDX 資料源紀律

- **Why**：資料源清楚、 UI 可追、與 mini-taiwan-pulse 的「Taiwan-first」原則對齊
- **What**：所有站牌 / 路線 / ETA 只用 TDX 官方；mock-data 僅 fallback
- **How**：`useNearbyStops` / `useStopRealtime` hook 內明確標源；UI 加 badge「即時 · TDX」/「模擬 · 20 站」
- **風險**：TDX API 停用會癱瘓 T-Bus；備援策略見主軸 4

### 5.3 主軸 3：Mobile-first UX

- **Why**：公車查詢 95% 場景是 mobile
- **What**：所有 UI 元素以 iPhone SE（375px）為基準優化
- **How**：sidebar 改成 sticky bottom sheet / 觸控目標 ≥ 44px / 一手可觸範圍優先
- **驗收**：iPhone SE 上 5 秒內看到附近 3 站的下班車時間

### 5.4 主軸 4：獨立部署與商業化準備

- **Why**：不強推商業化、但架構要允許未來 pivot
- **What**：Cloudflare Pages + Workers = 免費 100k/day、付費 tier 也是同平台
- **How**：Domain 用自己的（`t-bus.tw` 或 sub）不綁 GitHub Pages；Worker 設 rate limit 保留升級空間
- **反例警戒**：不預設加 payment gateway 或會員系統（YAGNI）

---

## 6. 未來發展方向

### 6.1 教育場景（可行性 ⭐⭐⭐）

- 國小 / 國中「社區公車」單元 lesson plan
- 特色：可實地帶學生到站牌 / T-Bus screen 對照
- 需要：跟 mini-taiwan-pulse 的教育 pilot 打包一起推

### 6.2 政府開放資料展示典範（可行性 ⭐⭐）

- 作為「TDX API 開放後、社群能做什麼」的 case
- 可能形式：g0v 專案分享、DevDays 展示

### 6.3 商業化（可行性 ⭐、不預設）

- 若真的走 → 走「工具付費」（無廣告版）或「客製化服務」（企業 / 教育機構 embed）
- 明確**不**走廣告 / 使用者資料變現

---

## 7. 策略原則（未來修訂參考）

### 7.1 Taiwan-first 資料源紀律

- 只用 TDX / 政府開放資料
- Mock 僅無 credentials 時 fallback、必顯示 badge

### 7.2 Mobile-first 決策順序

1. iPhone SE / Android 中低端能不能舒服用？
2. 桌面版才用？
3. iPad 平板？

### 7.3 Trade-off framework

- 修 UX bug > 加新功能（除非 unblock 新用戶）
- 補測試 > 加新功能
- 支援離線 > 追新 API
- 減依賴 > 加依賴（React 19 已激進、不再追 React 20 直到穩定）

### 7.4 反例警戒

- ❌ 不做導航（Google Maps 已強）
- ❌ 不做多元交通比較（scope 太大）
- ❌ 不做付費 API（毀掉開源承諾）
- ❌ 不做全球擴散（Taiwan-first）
- ❌ 不做 AI 「預測到站時間」等花招
- ❌ 不做即時通訊 / 社群功能

### 7.5 修訂時機

本文件修訂觸發條件（任一達即修）：
- 每 3 個月定期 review
- 一個 phase 里程碑完成或延誤 > 30%
- 使用者數突變（>50 人或跌到 0）
- TDX 政策或費率改變

**修訂紀律**：append-only、加條目、不刪舊段。

---

## 8. 實行步驟指引

### 8.1 立即行動（本週）

1. Review 本文件、若同意 → 開 GitHub Milestone 對應 Phase 1
2. 建立 `docs/known-issues.md` 追蹤已知限制
3. typecheck + lint 全綠

### 8.2 每個里程碑檢核點

- [ ] Code typecheck + lint pass
- [ ] 對應功能有 basic test
- [ ] README 有記錄新功能
- [ ] commit message 標段落（例 `[M1.1]`）

### 8.3 每季 review

- [ ] 上季里程碑完成率
- [ ] tech debt 清單增減
- [ ] 使用者 / 反饋（若有）
- [ ] 是否需修訂本 STRATEGIC_PLAN

---

## 9. 附錄

### 9.1 對位 mini-taiwan-pulse

| 項目 | mini-taiwan-pulse | T-Bus |
|------|------|------|
| 主軸 | 3D 資料視覺化 | 通勤實用查詢 |
| 前端主庫 | Three.js + Deck.gl + Mapbox | 只 Mapbox |
| 目標受眾 | 教育、資料新聞、政府 | 通勤族、mobile-first |
| Mode | 展示型 | 工具型 |
| 資料源 | 29 種混合 | 1 種（TDX）|
| Deploy | GitHub Pages | Cloudflare Pages + Workers |

### 9.2 修訂歷史

| 日期 | 版本 | 主要變動 | 修訂人 |
|------|------|---------|--------|
| 2026-07-05 | v1 | 首版（從 mini-taiwan-pulse 分家）| Claude 協助整理、seyen37 審閱 |

---

*本文件為 append-only、未來修訂請加條目、不刪舊段。過時內容加註「歷史備註」而非整段刪除。*

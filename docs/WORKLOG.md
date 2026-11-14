# T-Bus 工作日誌

---

## 2026-08-20（台北時間跨至 08-21 凌晨）

**起點**：使用者分享了一則介紹 Mobility Database（全球 GTFS / GTFS-RT / GBFS 目錄）的貼文，指定「評估能否用在 T-Bus」，關注面向是台灣資料涵蓋度。

**終點**：Worker 首次上線、KV 三層快取與 cron 預熱運作、四個資料品質 bug 修掉、以及一個躺在專案裡很久的錯誤數字被揪出來（TDX 限制是每分鐘 5 次，不是每小時 50 次）。

**測試**：Worker 從 0 個成長到 49 個，前端 11 個。

---

### 第 1 輪　評估 Mobility Database

查證台灣涵蓋度後否決。詳見 `docs/EVAL_MOBILITY_DATABASE.md`。

**過程中犯的錯**：第一版評估的核心理由是「靜態資料每次都打 TDX 很浪費，改 GTFS 可省額度」。實際讀 `cloudflare-worker/src/tdx-endpoints.ts` 後發現該優化早就做完了（`getCityStops` 一次抓整城市 `$top=9999` 並 cache 86400s）。**整份推薦的前提是錯的**，只憑 README 推論造成。已立規，見 `docs/PRINCIPLES.md` 原則 1。

真正的瓶頸是讀 code 才看到的：快取是 module-scope 的 `Map`，KV binding 在 `wrangler.toml` 與 `types.ts` 都還註解著。

### 第 2 輪　TDX GTFS 初探

查證 TDX GTFS 服務只有 `/V3/Map/GTFS/Static`（全國一整包、無參數）與 `Rail/{OperatorCode}`（只有軌道），**沒有分縣市的公車 GTFS**。方向從「改吃 GTFS」轉為「先修快取持久化」。詳見 `docs/GTFS_SPIKE.md`。

### 第 3 輪　KV 三層快取 + cron 預熱（B′）

實作記憶體 → KV → TDX 三層，並加 `scheduled` handler。

**修掉自己寫的 bug**：size guard 原本用 `body.length` 判斷是否超過 KV 上限，但 JS 的 `length` 是 UTF-16 code unit，一個中文字算 1、UTF-8 卻要 3 bytes。站名路線名幾乎全中文，會嚴重低估。改用 `TextEncoder().encode().byteLength`，並把同一份 buffer 直接交給 KV。

### 第 4 輪　三個資料品質問題

線上回應顯示 `city` 空、`destination` 空、路線重複。用**未授權的 TDX v2 basic endpoint** 實測真實回應形狀（不需憑證，很方便），查出根因：

| 症狀 | 根因 |
|---|---|
| `city` 永遠空 | `/v2/Bus/Stop` **根本沒有 `LocationCity` 欄位**，只有 `LocationCityCode` / `City` |
| `destination` 永遠空 | `/v2/Bus/StopOfRoute` **沒有任何終點欄位**，`EstimatedTimeOfArrival` 也沒有 |
| 路線重複 | StopOfRoute 是「一條附屬路線一筆」，310 有 4 筆 |

另外找到兩個沒被回報的問題：搜尋結果完全沒套用 `mergeSamePhysicalStops`（只有附近列表有），以及該函式的 `arr.length === 1` 捷徑會讓孤立站牌跳過去重。

**差點誤報**：一度得出「`mergeSamePhysicalStops` 從來沒被呼叫過」的結論，實際上是我在只 stage 了部分檔案的鏡像上跑 grep。見原則 6。

### 第 5 輪　終點顯示：車頭牌 vs 站序最後一站

修好後發現 310 顯示「捷運芝山站(福國)」但車頭牌寫「往士林」。查證後排除了解析 `SubRouteName` 的做法（格式完全不統一：`310往板橋` / `5` / `1717(捷運台大醫院站發經...)`），改用 `/v2/Bus/Route` 的頭尾牌，站序最後一站當 fallback。

### 第 6 輪　首次部署

`https://commuter-api.baoclaw-seyen37.workers.dev`

踩了兩個坑，兩個都寫進 `docs/DEPLOY.md`：

1. **手貼 secret 貼錯欄位** —— 把 36 字元的 SECRET 貼進 26 字元的 CLIENT_ID，線上一路回 `invalid_client`。而 `/health` 仍顯示 `source: tdx`，因為它只檢查環境變數非空。改用 `wrangler secret bulk` 從 JSON 檔上傳。
2. **用 `kv key list --binding CACHE` 驗證** —— 那個參數列的是 **preview** namespace（本機 Miniflare 用的，雲端永遠空），導致誤判「KV 完全沒生效」。要用 `--namespace-id`，**而且 wrangler v4 起還要加 `--remote`**（v4 把 KV 指令預設改成查本機）。

### 第 7 輪　擴大 cron 預熱範圍

發現 `citiesNear()` 會回傳 17 個縣市，但 cron 只熱 6 都，其餘全部踩冷啟動。擴大時特別把預熱清單與搜尋清單分開 —— `searchStopsByName` 會把清單每個城市的站點載進記憶體，擴到 17 城會逼近 Worker 的 128 MB 上限。

加了一條 invariant 測試：掃過台灣經緯度網格，確認 `citiesNear()` 可能回傳的每個縣市都在預熱清單裡。

### 第 8 輪　GTFS spike 完整實測（B″）

| 項目 | 數值 |
|---|---|
| 下載 | 436.8 MB |
| 解壓後 | 7,338 MB |
| **其中票價 + 幾何** | **6,908 MB（94%）** |
| `stops.txt` | **9.7 MB / 162,445 站** |
| `stop_id` ↔ `StopUID` | **200/200 命中** |
| `parent_station` 填充率 | 4.4% |
| HTTP Range | **不支援** |

**判斷修正**：第一眼看到「436.8 MB / 單檔 2.84 GB」時我說 B″ 出局。那太快了 —— 拆開檔案清單才發現 94% 是用不到的票價資料，需要的部分反而比 REST 更精簡。見原則 3。

結論仍是暫緩（不支援 Range 就沒有捷徑、ETA 一定得留在 REST、價值兌現在 Q4），但理由完全不同了。詳見 `docs/GTFS_SPIKE_RESULT.md`。

### 第 9 輪　cron 線上驗證 → 429 → 揪出錯誤數字

暫時把 cron 改到幾分鐘後強制觸發。結果：**11 個縣市只有第 1 個成功，其餘全部 429**。

寫了 `scripts/tdx-ratelimit-probe.mjs` 量測，第一階段就從 response header 拿到答案：

```
ratelimit-limit: 5
x-ratelimit-limit-minute: 5
ratelimit-reset: 18
```

**每分鐘 5 次。** 專案的 README、`tdx-client.ts`、`tdx-endpoints.ts`、`types.ts` 全都寫「50 req/hour」—— 那個數字從頭到尾是錯的，而我照著它做了整套設計。

兩個方向都跟假設不同：**每小時總量寬 6 倍（最多 300），但任何 60 秒視窗只能 5 次。** 危險的是「打太快」不是「打太多」。

### 第 10 輪　依真實限制重寫

| 項目 | 之前 | 現在 |
|---|---|---|
| `warmCityStatic` | `Promise.all` 併發 3 個 | 循序，每發前檢查額度 |
| cron | 每 12h 一班、17 城市 | 每小時一班、3 城市 |
| 額度策略 | 無 | 讀 `x-ratelimit-remaining-minute`，保留 3 次給使用者 |
| 429 | 靜默吞掉 | 預熱等視窗重置重試；使用者快速失敗 |
| `TTL_ETA` | 15s（4 次/分） | 20s（3 次/分），對齊 TDX 刷新頻率 |

順手清掉 `wrangler.toml` 裡的 `CACHE_TTL_*` —— **沒有任何程式碼在讀它們**，而且正在說謊（寫 15，實際 20）。改 var 一樣要 redeploy，放在那裡沒有任何好處。

---

---

## 2026-08-21　wrangler 升 v4

**目的**：解掉 `compatibility_date = "2026-01-01"` 在本機被降級到 2025-07-18 的落差，本機與線上行為不一致會在 debug 時誤導人。

**結果**：wrangler 3.114.17 → **4.125.0**，降級警告消失，typecheck 乾淨，49/49 全綠。

### 過程

**掃描先行**：升級前先掃過專案有沒有用到 v4 移除的東西 —— `legacy_assets` / `node_compat` / `usage_model` 設定、`wrangler publish` / `--node-compat` 指令、`getBindingsProxy()` API。**一個都沒有**，升級路徑乾淨。

**`@cloudflare/workers-types` 要一起升到 v5**。單獨 `npm i -D wrangler@4` 會 ERESOLVE，因為 wrangler 4.125 的 peer 要求 types `^5.x`，專案是 v4。用 `--force` / `--legacy-peer-deps` 只會留下型別與 runtime 不匹配的地雷，正解是兩個一起升。types v5 沒有動到我們用的 `KVNamespace` / `ExecutionContext` / `ScheduledController` / `ExportedHandler`。

### ⚠️ v4 讓昨天那個坑換了個方式重演

**v4 把 `kv` / `r2` 指令的預設從遠端改成本機**，要加 `--remote` 才查得到線上。昨天是 `--binding` 指到 preview namespace 讓我誤判「KV 沒生效」；升 v4 之後同一個誤判會用另一種方式發生，而且**連 `--namespace-id` 都救不了**。`DEPLOY.md` 與本檔的檢查指令都已補上 `--remote`。

### v4 順手解掉的與新給的

`wrangler dev` 現在把 binding 的 `Mode` 印成獨立欄位（`KV Namespace | local`）。v3 只在括號裡寫 `[simulated locally]`，正是我昨天沒注意到的那行。

**新的本機 cron 觸發端點**：`curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled"`，不需要 `--test-scheduled` 旗標。

### 靠它驗到了修正後的 cron 第一次完整跑完

線上 cron 從來只成功過 `1/11`（其餘全 429）。用本機觸發實跑，拿到 **`[cron] 預熱完成 3/3`**，而且 log 出現 `[rate] 剩 2 次（保留 3 給使用者），等 41s` —— 證明讓路機制是依據 TDX 回報的即時額度做決策，不是照固定間隔硬等。

**同時修正一個錯誤估算**：實測 9 個 request 花約 **4 分鐘**，不是原本註解寫的 3 分鐘。因為 `RESERVE_FOR_USERS = 3` 讓預熱每個 60 秒視窗只能發 2 次。

### 又一次差點誤報

看到連續四行 `等 60s` 就喊「抓到 bug、無限迴圈」。實際上它在正常推進，成功的 request 不會印任何東西，所以看起來像沒動。**「還在跑」跟「卡住了」的輸出長得一模一樣**，已補進 `PRINCIPLES.md`。


### 追加：cron 截止時間保護與耗時回報

承上一段「差點誤報」的另一面 —— 既然「還在跑」和「卡住了」的輸出長得一樣，就該讓它們不一樣。

**編排邏輯從 `index.ts` 搬到 `tdx-endpoints.ts`**（新的 `warmScheduledCities`）。它是 TDX 領域邏輯不是 HTTP 路由，而且這樣不必為了測試在 `index.ts` 開後門。

**截止 10 分鐘**，檢查點在每支 API 之前，最大超時 +65 秒，最晚約 11 分鐘結束，仍在 Cloudflare 的 15 分鐘上限內。

**每個城市的下落都要交代**：完成 / 失敗 / 截斷 / 完全沒輪到，四種狀態分開記錄並各自印出警告。有一條測試斷言四者相加必須等於城市總數。

新增 9 條測試，共 58/58。**反證做了兩輪，第一輪不算數**：
- 拿掉城市內截止檢查 → 參數變未使用、TypeScript 編譯失敗，測試根本沒跑（輸出是空的，很容易被誤認為反證完成）
- 改成條件永遠不成立（仍可編譯）→ 1 條變紅
- 拿掉 skipped 記錄 → 3 條變紅

已部署。


### 追加：cron 線上實效確認 —— 51/51，17 縣市全涵蓋

部署後隔天回頭數 KV，拿到 **51 個 key、17 個縣市全部涵蓋**（17 × 3 支 API = 51，理論最大值）。
昨天卡在「1/11 全 429」的東西現在是滿的，**全台沒有任何縣市的使用者會踩到冷啟動**。

**但過程中差點誤判成系統壞掉。** 我收工時給的計數指令回報「1」，而昨天明明有 5 個，
key 又只會因 TTL 消失而 TTL 還沒到。我第一個假設是「v4 改了輸出格式」—— **猜錯了**。

真正的原因：**PowerShell 5.1 的 `ConvertFrom-Json` 把 JSON 陣列當成單一物件往下傳，不展開**，
所以 `Measure-Object` 永遠回 1。PowerShell 7 才會展開。跟 wrangler v4 完全無關，
**這條指令從我收工寫下的那一刻就是壞的** —— 我當時說「現在是 5 個」，那個 5 是從前一則的
完整列表數出來的，我從來沒實際跑過自己交付的那條計數指令。

兩件事讓這次沒有演變成災難：
1. **先看原始輸出再動作**。開頭是 `[` 證明格式沒變，才沒跑去把 KV 和 cron 整個翻一遍
2. 檔案大小（12KB）明顯不符合「只有 1 個 key」，是個矛盾訊號

已補進原則 6。

### 追加：`/health` 不再說謊，上游全掛改回 502

清掉待辦裡最久的兩項。兩者的根源是同一件事：**8/20 憑證設錯時，系統從外面看起來完全正常** —— API 回 200 加 20 筆站牌（routes 全空），`/health` 回 `source: tdx` 說沒事，只有 `wrangler tail` 查得到 `invalid_client`。

**`/health` 改成真的去換 token。** 四種狀態：沒設憑證（200 mock）、正常（200 ok）、憑證錯（503 failed）、被限流沒驗證成（503 unverified + rate_limited）。額度見底時直接不驗證，不跟使用者搶最後一次。

**上游全掛丟 `UpstreamUnavailableError` → 502**，不再回 200 加空陣列。部分失敗照常回資料但帶 `partial` 欄位，且把兩種降級分開：`failedCities`（站牌完全不出現）與 `degradedCities`（站牌在但 routes/ETA 空）。後者正是 8/20 的症狀。

新增 13 條測試，共 71/71。四輪反證全部確認過，每輪都先確認編譯通過才算數。

#### 上線第一次呼叫就抓到我自己的錯

第一版把 429 也歸類成 `auth: "failed"`，部署後第一次呼叫 `/health` 就回報「憑證壞掉」——
**實際上憑證好好的，是 token endpoint 撞到限流。** 等於指控一個沒被驗證過的憑證。

這同時推翻了我寫在註解裡的一句推測：「auth endpoint 獨立於每分鐘 5 次額度，成本幾乎是零」。
**那句話沒有根據，只是聽起來合理，而且是錯的。** 已補進原則 2。

#### 順帶標記，沒動手

`searchStopsByName` 用 `Promise.all` 對 **6 個城市並發**、`searchNearbyStops` 對 3 個。
這正是 8/20 讓 cron 全面 429 的模式，只是在搜尋路徑上還沒修。現在 KV 是滿的所以打的是 KV，
看不出問題；但 KV 過期或冷 isolate 遇上 miss，就會一次對 TDX 併發 6 個，而限制是每分鐘 5 次。

#### 前端可選的跟進

`nearby` / `search` 回應多了選填的 `partial`。前端型別加上
`partial?: { failedCities?: string[]; degradedCities?: string[] }` 就能顯示
「部分區域資料暫時不可用」。不加也不會壞。


### 追加：`rateLimit` 不再回 `null`

`/health` 的 `rateLimit` 原本在冷 isolate 回 `null`。**`null` 是含糊的** —— 可能被讀成「沒有限制」而不是「還沒有資料」。改成永遠回物件，用 `known: true/false` 明講是哪一種，並附一句說明。

順便清掉重複：原本三個地方各寫一次 `getRateLimitState()` 的解構，其中兩處還用 `!` 非空斷言呼叫三次。抽成 `rateLimitInfo()`。

73/73，反證確認（退回 `null` → 2 條變紅）。

#### 驗證時差點又寫錯一條教訓

部署後同一秒驗證，看到的是**舊版的 `null`**。我的第一個假設是「PowerShell 的 JSON 轉換有問題」，而且正準備把「PowerShell 說謊」寫進 `PRINCIPLES.md`。

實際是**版本傳播**：等 20 秒重跑同一條指令就正常了。`Invoke-RestMethod` 完全沒問題。

如果那句話進了文件，下一個人會朝完全錯的方向防禦。已改成正確的教訓：**剛部署完就驗證，量到的可能是上一版，而失敗的樣子跟「程式有 bug」一模一樣**。分辨方法：等一下再跑同一條指令，變了就是傳播。


### 追加：TDX 網路呼叫閘門

清掉待辦第一項。原本的描述是「把 `searchStopsByName` 的 `Promise.all` 改成循序」，**但那樣是修錯地方**：

- 搜尋要 6 個城市就是 6 個 request，循序打完仍在同一個 60 秒視窗內，6 > 5 照樣有一個 429
- 而 KV 命中時併發是對的（KV 讀不吃額度），改循序只會讓正常情況變慢

所以閘門下在 `tdx-client.ts`「真正打網路」那一層：呼叫端維持 `Promise.all`，只有 KV miss 之後的網路呼叫排隊。共用一層，nearby / search / 路線索引 / ETA batch / cron 預熱全都受惠。

新增 5 條測試，共 78/78。

#### 反證抓到我自己的死碼

第一輪反證（拆掉 `tdxGate.then(fn, fn)` 的 onRejected）**全綠**。我一度以為測試不夠力，實際是**那個參數永遠不會被呼叫** —— `tdxGate` 被下一行中和成 resolved，不可能 rejected。而註解還寫著「避免一次錯誤把整條鏈卡死」，講對了目的、指錯了機制。

改對之後重做：拿掉真正的中和那行，**6 個測試變紅、三個測試檔整個掛掉**。已補進原則 6：反證全綠時要問的第二個問題是「這段程式真的會被執行嗎」。


### 追加：濫用防護（兩層）

清掉待辦裡的 rate limiting。原本的描述是「Worker 公開、CORS 擋不住 curl、加個 WAF rule」，**但那個描述有兩個問題**：

1. `*.workers.dev` 上沒有 WAF 可用（WAF 規則掛在自有 zone）
2. 更重要的是，**單純限制請求數不能保護 TDX**

第 2 點是這一輪的核心發現。被打時燒掉的是三種不同預算，脆弱程度差很多：

| 預算 | 上限 | IP 限流保護得到嗎 |
|---|---|---|
| Cloudflare 請求 | 10 萬/日 | ✅ |
| KV 讀取 | 10 萬/日 | ✅ |
| **TDX** | **每分鐘 5 次** | ❌ |

TDX 擋不住的原因很具體：**ETA 的快取 key 是站牌清單**。把 lat/lon 稍微變一下就是不同的站牌組合、不同的 key、一次新的 TDX 呼叫。**十幾組座標就能在單一 colo 的 60 次限額內把 TDX 那分鐘打光**，而合法使用者會跟著一起 429。加上 binding 的計數器是 per-colo，分散來源還會拿到多份額度。

所以做了兩層：

- **第 1 層**：Rate Limiting binding，每 IP 60 次/60 秒，檢查在所有 handler 之前（被擋的請求不產生任何 TDX 呼叫）
- **第 2 層**：`tdxFetchCachedStaleOk` —— TDX 餘額 ≤1 時不再為了刷新一筆 ETA 把最後額度用掉，改回最多 2 分鐘內的過期快取並標記 `stale` / `staleAgeSec` / `staleReason`

新增 9 條測試，共 87/87。三輪反證確認過（限流移到 handler 之後 → 3 紅；限流器故障改成擋掉 → 1 紅；拿掉 stale fallback → 1 紅）。

**線上實測**：打 75 次不存在的路徑得到 `404 x 61` / `429 x 14`。設定是 60/60s，61 是計數視窗邊界的正常誤差。這條路徑不碰 TDX，所以測試本身零額度消耗。

#### 又一條名不副實的測試

原本寫了一條叫「額度見底時改回過期快取並標註 stale」，但 `TTL_ETA` 是 20 秒的模組常數，測試裡沒辦法讓它在合理時間內過期 —— **第三步實際只驗到「快取命中所以沒多打」**。已改名成它真正在做的事，並在註解標明 stale 路徑由 client 層那條測試守著。


### 追加：`$top=9999` 資料截斷 —— 台北漏了 65% 的站牌

原本要做的是「站名索引預建」（待辦 #1），量基準線時順手看了一眼筆數，
`/v2/Bus/Stop/City/Taipei?$top=9999` 回 **9,999 筆**。剛好等於上限，那就不是「剛好」。

用 `$skip` 分頁掃完，寫成 `scripts/measure-truncation.mjs`：

| 縣市 | 真實站牌數 | 我們看到的 | 漏掉 |
|------|----------:|----------:|-----:|
| 台北 | 28,742 | 9,999 | **18,743（65%）** |
| 台中 | 14,050 | 9,999 | 4,051（29%） |
| 花蓮 | 350 | 350 | 沒截斷 |

`StopOfRoute`（台北 1,239）與 `Route`（415）都遠低於上限，沒有截斷問題，不用動。

**這件事從專案第一天就存在**，而且沒有任何徵兆：TDX 不報錯，滿一頁的回應跟完整回應
長得一模一樣，我們的快取還把這份殘缺資料存 24 小時，等於自己把錯誤放大又延長。
使用者在台北搜尋站牌，有三分之二的站牌根本不在候選裡。

### 追加：分頁修完整 + 精簡格式（一起做）

兩件一起做的理由是它們互相抵銷：資料補完等於量變三倍，若還存 TDX 原始回應，
台北一個城市就 12 MB 起跳。壓成 array-of-arrays 之後每筆 **122 bytes**：

| | 台北一個城市 |
|---|---|
| 原本（截斷的原始回應） | 4.04 MB，**只有 9,999 站** |
| `$select` 後的 JSON | 9.54 MB，28,742 站 |
| **精簡 array-of-arrays** | **3.36 MB，28,742 站** |

**資料完整了，體積反而比以前小。** 六都搜尋的記憶體從約 24 MB 降到估 12 到 13 MB ——
待辦 #1 原本要靠倒排索引解的記憶體壓力，被這個改動先解掉一半。

實作三件事：`$select` 只取需要的欄位、`$skip` 每頁 10,000 分頁抓完、壓成固定欄序的陣列。
（欄位數最後定案是 `$select` 7 個、精簡格式 8 欄 —— 收工複查時發現原本寫成 9，那個數字從頭就是錯的。）
`KV_PREFIX` 從 `tdx:v1:` 升 `tdx:v2:`（快取值格式變了就一定要升版，否則新 code 會把舊格式當新格式讀）。
舊的 v1 key 放著自然過期，24 小時內自己消失。

順手拿掉 `stopCityLabel` 的 `LocationCity` 分支：`$select` 只敢放實際回應裡看過的欄位名，
`LocationCity` 從沒出現過，所以線上永遠拿不到 —— 留著就是假裝會用到的死分支。

**94/94**（新增 7 條測試）。反證兩輪：
- 拿掉分頁（一頁就 return）→ 3 條紅，含最刁鑽的「剛好一頁滿」那條
- 拿掉壓縮（直接存原始物件）→ 4 條紅

### 又一次差點被自己的測試騙

新寫的第 4 條測試紅在「KV 是空的」。第一反應是分頁在查詢路徑上沒生效，
但同一支腳本單獨跑卻是對的。真正的原因是測試自己：
`import('tdx-client.js?cold=N')` 拿到的是**另一個模組實體**，
而 `tdx-endpoints` 是用不帶 query 的 `./tdx-client.js` 匯入的。
我清的是沒人在用的那份快取，前一條測試留下的記憶體快取照樣命中，
第 4 條根本沒去打 TDX，也就沒寫 KV。已寫進 PRINCIPLES #22。

### 部署前的 probe 抓到一個潛伏很久的 bug

`STOP_SELECT` 裡的 `LocationTown` 沒有被 `$select` 過，所以寫了
`scripts/probe-select.mjs` 先打真的 TDX。第一次跑就 400：

```
odata語法錯誤: No property or field 'LocationTown' exists in type 'BusStop'
```

**那個欄位根本不存在。** 也就是 `BusStop.town` **從專案第一天起就永遠是空的** ——
因為它是 optional，前端看起來只像「這一站剛好沒有行政區」，
沒有任何人覺得奇怪，也沒有任何測試會紅。

處理：`STOP_SELECT`、`TdxStopRaw`、精簡格式（9 欄降 8 欄）一併移除 `LocationTown`；
`types.ts` 的 `town?` 保留但註記清楚走 TDX 永遠不會有值，要真的填它得換資料源。
probe 也多打第三發不帶 `$select` 的請求，印出 `BusStop` 的完整欄位清單 ——
以後要加欄位先看那一份，不要照著型別定義猜。

寫進 PRINCIPLES #23（假的 fetch 驗不了真的 API 語法）與
#24（optional 欄位永遠是空的，跟「這筆剛好沒有」長得一樣）。

反證第三輪：把不存在的 `LocationTown` 加回精簡格式 → 2 條紅。

### probe 第二次：通過，並且拿到 `BusStop` 的完整欄位清單

Taipei / NewTaipei 都 `HTTP 200`。不帶 `$select` 的第三發回來的完整欄位是：

```
StopUID  StopID  AuthorityID  StopName  StopPosition  StopAddress
Bearing  StationID  City  CityCode  LocationCityCode  UpdateTime  VersionID
```

**一共 13 個，沒有任何行政區欄位** —— `town` 的事到此結案，不是名字打錯，是真的沒有。

有沒有值得補進索引的？沒有：`StopID` 我們用 `StopUID` 就夠，`StationID` 是把同站的不同
方向「合起來」而不是拿來分辨同名站，`UpdateTime` / `VersionID` 是版本資訊（即使不
`$select` TDX 也照回，但壓縮時就丟掉了）。**維持 8 欄。**

順帶再確認一次 ADR-006：probe 回的第一筆就是 `TPE10000 蘆洲總站`，
`City=Taipei` 但 `LocationCityCode=NWT`。業管在北市、實際在新北，優先順序是對的。

### 事故：部署後第一次線上量測 —— 106 秒、502、六都全滅

`warm-v2.mjs` 第一輪的輸出：

```
第 1 輪  HTTP 502  106615ms  站牌 0 筆
第 2 輪  HTTP 200  108155ms  站牌 20 筆  ❌ 失敗：Taipei, NewTaipei, Taoyuan, Tainan, Kaohsiung  ⚠️ 降級：Taichung
第 3 輪  TypeError: fetch failed（UND_ERR_HEADERS_TIMEOUT）
```

**106 秒是關鍵線索。** 如果只是被 429 擋掉，一輪應該幾秒就結束。花了 106 秒代表
那些 request 大多是成功的，時間真的花在抓資料上，然後**成果被丟掉了**。

兩個根因：

1. **算術上就不可能。** 冷快取的一次 `/search` 要 fan-out 6 個城市，分頁後需要
   10 到 20 個 request，TDX 每分鐘只有 5 次。改動前是 6 vs 5，卡在邊緣、偶爾掉
   一個城市，一直被 cron 預熱掩蓋著。我把「偶爾缺一個」推成了「必定 502」。
2. **進度會蒸發。** `fetchAllCityStops` 一頁撞 429 就整城 throw，前幾頁花掉的額度
   連同資料一起消失。六都在同一個閘門裡交錯排隊，每個都可能死在最後一頁。

第 3 輪的 client 端 timeout 是下游症狀，不是另一個 bug。

### 修法：使用者路徑不分頁（ADR-023）

分工改成：

| | 抓幾頁 | TTL | 何時 |
|---|---|---|---|
| **使用者路徑** | 只抓第 1 頁 | 1 小時 | KV 沒有完整版時 |
| **cron 預熱** | 分頁抓完整 | 24 小時 | 每小時 3 個縣市 |

使用者拿到的是台北 10,000 站 —— **就是這個專案至今一直在給的量**，不是退步，
是回到原狀，再由 cron 在當天升級成 28,742。回應新增 `partial.truncatedCities`
誠實標記哪些城市只有第一頁。

三種降級刻意分開講：`failedCities`（完全沒有）、`truncatedCities`（有但不完整）、
`degradedCities`（站牌在、路線/ETA 缺）。合併成一個欄位前端就分不出來該顯示什麼。

兩個例外：小縣市第一頁不滿 10,000 就直接升格成完整版（花蓮 350 站不該每小時被
重抓）；`getStopDetail` 在第一頁找不到那一站時會補完整個城市，否則會變成
「搜尋列得出來的站，點進去說不存在」。

**98/98**（新增 5 條）。反證四輪：使用者路徑改回分頁 → 2 紅；不標 truncated → 3 紅；
詳情不補完整 → 1 紅；小縣市不升格 → 4 紅。

寫進 PRINCIPLES #25：**讓上游呼叫次數變多的改動，要對每一條會走到它的路徑分別算帳。**
我寫 `fetchAllCityStops` 時只算了 cron 那條，沒算使用者路徑，而 94 條測試全綠 ——
因為假的 fetch 沒有額度這個概念。

### 修正後的線上量測

部署 ADR-023 之後：

```
第 1 次  HTTP 200   10645ms  失敗:無  只有第一頁:Taipei,NewTaipei,Taoyuan  路線/ETA缺:無
第 2 次  HTTP 200     172ms
第 3 次  HTTP 200     127ms
第 4 次  HTTP 200      87ms
```

**熱路徑 87ms**，而且四次都沒有任何降級。502 與 106 秒的問題結束。

⚠️ **第 1 次的 10.6 秒不能拿來跟 1872ms 的基準線比。** 兩個理由：

1. `只有第一頁:Taipei,NewTaipei,Taoyuan` 代表 KV 還沒被 cron 填滿
2. 台北的 StopOfRoute / Route 也因為升 v2 而全冷，那 10 秒裡很可能混著它們的
   首次抓取 —— **而且抓成功不會出現在 `degradedCities` 裡，所以從輸出看不見**

真正可比的冷啟動數字要等 cron 把台北補完（UTC 11:00 那班）之後再量一次。

另外要更正我自己稍早的比較：82.7s（冷）對 1872ms（熱）本來就不可比，
而且改動前的冷啟動同樣是六都各抓一個幾 MB 的 `$top=9999`，量級沒變 ——
**變的是它現在不會 502。**

### 收工時的線上狀態

已部署（Version `e4bee0e0`）。實測：

| 項目 | 結果 |
|---|---|
| 熱 isolate 的 `/search` | **87ms**，四次連打都沒有任何降級 |
| `failedCities` | 無 |
| `degradedCities` | 無 |
| `truncatedCities` | Taipei、NewTaipei、Taoyuan（**預期中**，等 cron 補） |
| 資料完整度 | 六都可查，大縣市暫時是第一頁（= 這個專案至今一直在給的量） |

**還沒量到的**：乾淨的冷 isolate 數字。要等 cron 把台北的完整版與
StopOfRoute / Route 都寫進 KV（UTC 11:00 / 台北時間 19:00 那班）之後，
跑 `node scripts/warm-v2.mjs`，第一發才是可以跟 1872ms 對照的數字。

## 待辦與下次起手點（08-21 版，**已被文末 08-25 版取代**）

> 保留作為當時的紀錄。**現行待辦看本檔最後一節。**

### 一句話交接

**線上是穩的**（version `358b50c2`）：熱路徑 87ms、沒有失敗、沒有降級。
台北等大縣市的完整版由 cron 在幾小時內補齊，`完整版站牌 N/17` 這個分數會自己往上爬。
下次接手先跑下面那段 KV 盤點看分數，再看待辦 #1。

### 立刻可做的驗證（不需要我）

```powershell
$NS = "dcf0b24363d843839a7bd4a8d8beec56"
$keys = (npx wrangler kv key list --namespace-id $NS --remote | ConvertFrom-Json)
"總 key 數    : $($keys.Count)"
"完整版站牌  : $(@($keys.name | Where-Object { $_ -like 'tdx:v2:stops-compact/*' }).Count) / 17   ← 這一個數字最會說話"
"只有第一頁  : $(@($keys.name | Where-Object { $_ -like 'tdx:v2:stops-page1/*'   }).Count)        （使用者路徑寫的，1 小時後自己消失）"
"還沒過期的 v1: $(@($keys.name | Where-Object { $_ -like 'tdx:v1:*' }).Count)                     （2026-08-22 之後應該是 0）"
```

⚠️ **這段在 2026-08-21 升 v2 時改過。** 舊版的 regex 是
`.*City/([A-Za-z]+)\?.*`，對不上 v2 的 `stops-compact/Taipei` ——
**驗證指令會跟著 key 命名一起過期，而過期的驗證指令只會回 0，看起來像壞掉。**

⚠️ **`.Count` 一定要用 `@(...)` 或 `(...)` 包起來取，不要 `| Measure-Object | % Count`。**
PowerShell 5.1 的 `ConvertFrom-Json` 會把 JSON 陣列當成**單一物件**往下傳，不展開，
所以 `Measure-Object` 永遠回 1，不管裡面有幾筆。PowerShell 7 才會展開。
2026-08-21 就被這個騙過：實際有 51 個 key，指令回報 1，害我以為 KV 出問題。
**`1` 比 `0` 危險 —— 它看起來像「有東西只是不多」，不像明顯的壞掉。**

**key 數量會說話。** 17 個縣市全熱完是 51 個（17 × 3 支 API）。
2026-08-21 升 v2 前實測達 **51/51**；升 v2 之後計數從 0 重新開始，
「完整版站牌」那一列會在一天之內爬回 17。

### 未完事項（依優先級）

1. **等 cron 補完台北後，量一次乾淨的冷 isolate** —— v2 已上線，熱路徑實測 **87ms**。但冷啟動的數字還被「KV 沒填滿」污染著，要等 UTC 11:00（台北時間 19:00）那班 cron 把台北的完整版與 StopOfRoute / Route 都寫進去，再跑 `node scripts/warm-v2.mjs`，第一發就是可比的冷啟動數字（對照組 1872ms）。

   同時確認 `只有第一頁` 那行變成 `無`。

2. **站名索引預建丟 KV（縮小範圍）** —— 記憶體壓力已被精簡格式解掉一半（估 12 到 13 MB）。剩下沒解的是「非六都無法搜尋」：`MAJOR_CITIES` 只有 6 都，新竹以南的使用者搜不到自己家的站牌。等 #1 的數字出來再決定優先級。
3. **商用會員評估** —— 每分鐘 5 次撐不住多使用者。一個人盯著站牌就吃掉 3 次。這已經不是工程問題，是產品能不能開放的問題，優先級比原本 roadmap 排的高。
4. **B″ GTFS ingest** —— 暫緩。等 Q4 客運圖層或時刻表功能排進來再回頭看，數字都在 `docs/GTFS_SPIKE_RESULT.md`。

### 這一輪學到最貴的一課

**修好了一個潛伏很久的資料 bug，然後親手造出一個當下就在痛的線上 bug。**

`$top=9999` 的截斷是隱形的：沒有錯誤訊息、資料看起來正常、快取還幫忙延長它，
從專案第一天就在漏台北 65% 的站牌。找出來、修好、94 條測試全綠、反證三輪。

然後它上線，一次 `/search` 花 106 秒、回 502、六都全滅。

原因不在那個修法本身，在於**我只算了 cron 那條路徑的額度帳**。分頁把一個城市
從 1 個 request 變成 3 個，cron 有讓路機制所以沒事；但 `/search` 要 fan-out
6 個城市 = 10 到 20 個 request，對上 TDX 每分鐘 5 次，**在算術上不可能成功**。

而 94 條測試一條都沒紅，因為它們的 `fetch` 是假的 —— 假的上游沒有額度、
沒有 429、沒有網路時間。測試證明了邏輯對，證明不了它在真實約束下活得下來。

三條原則從這裡來：#23（假的 fetch 驗不了真的 API 語法）、
#25（讓上游呼叫次數變多的改動，要對每一條路徑分別算帳）、
#26（基準線要連同條件一起記錄）。

**然後同樣的形狀又發生了一次。** 修那個退化的時候（ADR-024），
我把「盤點不出來」寫成回空集合，於是「全部都缺」，於是每一班都挑最前面三個，
輪替表死掉、其餘 14 個縣市永遠不會被預熱 —— 又是一個比不做還糟的 fallback。

差別在這次是**反證跑到第五輪、看整合那一層的時候**抓到的，沒有上線。
前四輪反證都只動了新寫的那兩個函式，全部紅在該紅的地方，
但 bug 不在函式裡，在**怎麼把它們接上去**。#29 從這裡來。

### 已完成（2026-08-20 至 21）

- ✅ KV 三層快取 + cron 預熱 → 線上 51 個 key、17 縣市全涵蓋
- ✅ 四個資料品質問題（路線重複、終點空、城市空、搜尋沒合併）
- ✅ 終點改用車頭牌，站序最後一站當 fallback
- ✅ 首次部署 + wrangler 升 v4（解掉 compatibility_date 落差）
- ✅ cron 截止時間保護與逐項耗時回報
- ✅ `/health` 真的驗證憑證，並區分憑證錯與被限流
- ✅ 上游全掛回 502，部分失敗在回應裡講清楚
- ✅ `/health` 的 `rateLimit` 不再回含糊的 `null`
- ✅ TDX 網路呼叫閘門（KV 命中維持併發，只有 miss 排隊）
- ✅ 濫用防護兩層：IP 限流 60/60s + TDX 額度見底改回過期快取
- ✅ 揪出 `$top=9999` 資料截斷（台北漏 65%），改成 `$select` + `$skip` 分頁 + 精簡格式，KV 升 v2
- ✅ 揪出 `BusStop` 根本沒有 `LocationTown` —— `town` 欄位從第一天起就是空的
- ✅ 修掉分頁造成的線上退化：使用者路徑不分頁，完整性交給 cron（ADR-023），熱路徑實測 87ms
- ✅ 修掉 WORKLOG 裡跟著 v1 key 名一起過期的驗證指令
- ✅ cron 先補「KV 裡缺完整版」的縣市，升版後不再需要人工介入（ADR-024）

## 2026-08-21 續　收工後再開工

### 檢視收工文件時抓到兩個自己寫的錯

1. **`$select` 的欄位數，文件寫 9，實際是 7** —— 回頭查，這個數字**從頭到尾就沒對過**
   （拿掉 `LocationTown` 之前是 8）。「9 欄降 8 欄」講的是精簡格式的欄數，
   兩個不同的數字被我混在一起寫。
2. **`LocationCity` 的註解在說謊** —— 寫著「留著只是記錄『這個欄位存在過』」，
   但 probe 拿到的完整欄位清單證明它**從來沒存在過**。已改成警告標記，
   把 13 個真實欄位列進註解，並指向 `probe-select.mjs`。

其餘交叉檢查都過：ADR 編號連續、PRINCIPLES 編號連續、文件引用的編號全部存在、
KV key 名與 code 一致、沒有殘留「使用者路徑會分頁」的舊說法。

### 待辦 #2：cron 先補缺（ADR-024）

輪替表是死的 `(hour × 3) mod 17`，所以升 v2 之後台北空等五小時。
改成每班先用一次 `env.CACHE.list({ prefix })` 盤點誰缺完整版，缺的排前面。

盤點**不吃 TDX 額度**，只花個位數 KV 讀取。關鍵是用 `list` 而不是逐一 `get` ——
後者會把 17 個縣市的 value（20 MB 以上）讀進 isolate 記憶體，只為了回答「有沒有」。

### 反證跑到第五輪才抓到的自種 bug

前四輪反證都紅在該紅的地方，但跑完之後我回頭看整合的部分，發現一件事：

**我把「盤點不出來」寫成回空集合**，於是 `WARM_CITIES.filter(不在裡面)` 是全部 17 個，
於是每一班都挑最前面那三個 —— **輪替表等於死掉，其餘 14 個縣市永遠不會被預熱。**
沒綁 KV 的本機開發、以及線上 `list` 爆掉的時候都會踩到。

**比不做這個功能還糟。** 改成回 `null` 表示不知道，這時退回純輪替，
並補了第五輪反證（把「不知道」當成「全部都缺」→ 3 紅）。

這是同一個教訓在這個專案的第三次：`rateLimit: null`、PowerShell `Measure-Object` 回 1、
`town` 永遠是空字串 —— **空值看起來像正常值**。

**112/112**（新增 14 條）。

### 已部署

Version `358b50c2`。112/112、typecheck 乾淨。

驗證不用等 —— **KV 盤點現在就看得到**（見上面「立刻可做的驗證」那段），
`完整版站牌 N/17` 這個分數就是 ADR-024 的儀表板：每小時往上爬就代表它在做事。

下一個整點的 cron log 預期長這樣：

```
[cron] 本班預熱 3 個縣市: Taipei(補缺), NewTaipei(補缺), Taoyuan(補缺)（KV 已有完整版 3/17，截止 10m0s）
```

`(補缺)` 標記逐漸消失 + 分數爬到 17/17 = 完成。
台北的 `(補缺)` 不見之後，跑 `node scripts/warm-v2.mjs` 就是待辦 #1 要的
乾淨冷啟動數字（對照組 1872ms）。

### 這個專案現在的形狀（給下次接手的自己）

```
使用者請求 ──► 記憶體快取 ──► KV ──► TDX（有閘門、序列化）
                                      每分鐘 5 次，這是所有設計的硬約束

  /search      六都 fan-out，每城市最多 1 個 request，缺完整版就標 truncated
  /nearby      citiesNear() 決定 2 到 3 個城市，同上
  /eta         TTL 20 秒，額度見底改回 2 分鐘內的過期資料並標 stale
  /health      真的去換 token，區分「憑證錯」與「被限流」

cron（每小時）─► 先盤點 KV：誰缺完整版就排前面，再用輪替表補滿到 3 個
                 3 個縣市 × 3 支 API，站牌分頁抓完整（大縣市 2 到 3 頁）
                 每一發之前讓路，保留 3 次給使用者
                 10 分鐘截止保護，跳過誰會明講
```

**兩條路徑的分工是這個專案最重要的一件事**：使用者路徑求快且額度可控
（每城市最多 1 個 request），完整性由 cron 在背景慢慢補。
任何讓「使用者路徑的上游呼叫次數」變多的改動，都要先算 PRINCIPLES #25 那筆帳。

三份文件的分工：**WORKLOG** 是發生過什麼（含失敗與誤判）、
**ADR** 是為什麼這樣決定（含被推翻的）、**PRINCIPLES** 是下次別再犯什麼。
數字與實測結果放 WORKLOG，取捨與 trade-off 放 ADR，可遷移的教訓放 PRINCIPLES。

### 清理　—— **2026-08-23 已完成**

- ~~`cloudflare-worker/tail.log`（診斷殘留，`*.log` 已被 gitignore）~~ 已刪
- ~~`spike-out/`（含 436.8 MB 的 GTFS zip，已 gitignore，可直接刪）~~ 已刪
- 另外清掉當時沒列到的 `cloudflare-worker/taipei-stops.json`
  （4.04 MB TDX 原始傾印，無任何程式引用，已加進 `.gitignore`）——
  它躺在未追蹤清單裡，差點被一起 commit 進去。見 PRINCIPLES #29

## 2026-08-23　進版控

08-21 之後停了兩天。回來第一件事不是寫新功能，是發現**這兩天的工作完全沒進版控**。

### 現況盤點

```
git log      1 個 commit（07-05 從 mini-taiwan-pulse 分家）
工作區       39 檔已修改（+7,898 / −6,344）、25 檔未追蹤
```

未追蹤的那 25 檔包含**這個專案幾乎全部的資產**：
`docs/ADR.md`（23 條）、`docs/WORKLOG.md`、`docs/PRINCIPLES.md`、`docs/DEPLOY.md`、
`cloudflare-worker/test/` 底下 10 支測試、`scripts/` 底下 6 支量測腳本。

origin 與 backup 兩個 remote 都設好了，**從 initial 之後一次都沒推過**。
也就是說：那兩天做的一切 —— 包含揪出 `$top=9999` 截斷、
把 106 秒的線上退化修回 87 毫秒 —— 只存在於一台機器的工作目錄裡。

### 差點把 5,400 行雜訊一起 commit 進去

原本要照 39 檔的規模去規劃 commit 切分。但那個 diff 的形狀不對：
**幾乎每個檔案的增刪行數都對稱**，連跟本次主題無關的
`src/lib/taiwanHolidays.ts`、`src/i18n/dictionaries.ts` 都在列。

```
git diff --stat                      39 檔、+7,898 / −6,344
git diff --stat --ignore-cr-at-eol   13 檔、+2,432 /   −878
```

**26 檔是純行尾翻動。** 5,400 行雜訊會把真正的 2,432 行工作完全埋掉。

根因：本 repo 的 `core.autocrlf` **未設定**，也沒有 `.gitattributes`。
initial commit 存的是 LF，工作區的 `src/**` 是 CRLF，git 不做轉換
→ 每一行都算改過。

放上 `.gitattributes`（`* text=auto`）之後，`git diff` **立刻從 39 檔降到 13 檔**
—— 連正規化 commit 都不必做。見 ADR-028。

### 另一個躺在未追蹤清單裡的東西

`cloudflare-worker/taipei-stops.json`，**4.04 MB**，帶 BOM，
內容是 `$top=9999` 截斷調查時抓下來的 TDX 原始回應。
`src` / `test` / `scripts` / `docs` **全都沒有引用它**。

如果照著「未追蹤的都 `git add`」去做，這 4 MB 會永遠留在 repo 歷史裡。
已加進 `.gitignore` 並刪除。

同時清掉 WORKLOG 先前自己列在「清理」的另外兩項：
`cloudflare-worker/tail.log`、`spike-out/`（含 436.8 MB 的 GTFS zip）。

### 六筆 commit

```
a644f94  chore: 加入 .gitattributes 終結行尾雜訊，並補齊 .gitignore        31 +
ab00704  feat(worker): TDX 額度閘門、站牌分頁與濫用防護，並升 wrangler v4  2,401 +
ebed1c5  fix(commuter): 前端配合 worker 的精簡格式與分頁調整                  15 +
36a39b9  test: worker 測試套件（10 支）與 mergeStops 測試                  2,400 +
a014158  chore(scripts): 量測與探針腳本                                    1,025 +
1cbca2f  docs: ADR / WORKLOG / PRINCIPLES / DEPLOY / GTFS 評估             1,861 +
```

`516732e..1cbca2f`，origin 與 backup 皆同步。最後 `git status --short` 為空。

**原本規劃是七筆，wrangler v4 獨立一筆。** 實際做的時候併回 worker 那筆 ——
`wrangler.toml` 的 v4 語法與 worker 程式碼互為前提，拆開會留下
**中途 checkout 建不起來的 commit**。見 ADR-029。

### 這一輪學到的

兩天的工作、23 條 ADR、94 條測試、一個上線的 Worker，
全都靠一台機器的硬碟活著 —— 而且是在「已經設好兩個 remote」的情況下。

**紀律做得再好，沒推出去就等於沒有。** → PRINCIPLES #37

---

---

## 2026-08-25　TDX 金鑰因月點數用盡被停權

**起點**：使用者轉貼一封 TDX 系統信，內容說「虛擬點數用量達基礎會員上限，API 金鑰使用權限已停止，當月無法再使用」，要求先判斷真偽再處理。

### 先確認信件真偽，不點信裡的連結

TDX 確實有虛擬點數與訂閱收費制度（官方有 `/pricing` 與點數收費討論串），寄件網域 `transportdata.tw`、窗口 `tdx@motc.gov.tw` 都與真正的 TDX 一致，所以制度背景為真。但正確做法是自己開瀏覽器登入後台核對，不走信裡的按鈕，這樣同時防一封做得很像的仿冒信。

### 讀 code 後推翻我自己前一則的判斷

一開始我依 `tbus-deploy` 記憶裡的舊待辦，跟使用者說「/health 只檢查環境變數、上游會靜默回 200 加空陣列」。讀了 `index.ts` 與 `tdx-client.ts` 才發現這兩件早就修好了（ADR-018、ADR-019），那份待辦是舊的。這是 PRINCIPLES #1 的又一次應驗，差點在沒讀 code 前就開工做已經存在的東西。已把 `tbus-deploy` 的三條過時待辦標掉。

### 用 `.dev.vars` 憑證擷取停權的真實簽章

裝置端沒有對外網路（node fetch 回 `EAI_AGAIN`），改在雲端容器跑最小 probe：

- 正確 id + 正確 secret（停權中）：`400 {"error":"unauthorized_client","error_description":"Invalid client credentials"}`
- 正確 id + 錯 secret：一字不差的同一個回應
- 錯 id：`400 invalid_client`

結論：同一份憑證在 8/21 還能灌滿 51 個 KV key，現在被拒發 token，所以是帳號停權不是憑證壞掉（獨立佐證信件為真）。而且停權與 secret 打錯在 token endpoint 回同一個 `unauthorized_client`，分不出來，只有 client_id 錯才回 `invalid_client`。

### 後台真實數字（使用者授權我用瀏覽器登入抓）

會員中心 session 本來就有效，沒碰到密碼。8 月：點數用量 3/3（用滿基礎會員每月 3 點上限）、呼叫 913 次、資料量 941 MB，用量集中在 8/21 到 8/25，正是 cron 上線那幾天。用量按月計、月初重置，下次約 9/1。

### 計費模型（使用統計頁「明細」）

關鍵在分頁：**GTFS服務Beta = 0 點**（8/21 那筆 494 MB 的 GTFS 下載點數是 0），整月 3.581 點全部來自 PTX 基礎服務（REST）。基礎服務幾乎純按資料量計點，約 0.0068 到 0.0085 點/MB（台北站牌 12,396 KB 到 0.083、台北路線站序 37,471 KB 到 0.246），呼叫次數幾乎不算（台北 ETA N1 三次 18 KB 才 0.002 點，形同免費）。

換算：3 點約等於 400 MB/月約等於 13 MB/日 基礎服務。現在 cron 一天約 85 到 100 MB，是預算的約 6 到 7 倍。

每日明細（基礎服務）：

| 日期 | 呼叫次數 | 傳輸量 KB | 點數 |
|---|---|---|---|
| 08-20 | 16 | 73,299 | 0.489 |
| 08-21 | 235 | 125,304 | 0.966 |
| 08-22 | 275 | 102,757 | 0.85 |
| 08-23 | 227 | 88,123 | 0.736 |
| 08-24 | 158 | 68,096 | 0.54 |

（另 GTFS Beta 8/21：2 次 505,623 KB，0 點）

### 成本結構跟直覺相反

吃掉點數的是 cron 用 REST 預熱的靜態大包（城市站牌，尤其路線站序 StopOfRoute），不是使用者的 ETA 輪詢，ETA 便宜到可以忽略。這一點直接改變解法方向，見 ADR-027、PRINCIPLES #32。

### 做了什麼（task 3）

`/health` 換 token 失敗改成分四類，遇到 `unauthorized_client` 回 `auth: "rejected"` / `reason: "credentials_rejected"`，並誠實說「secret 錯 或 月點數用盡停權，兩者無法從回應區分，請看會員中心」，不再像舊版誤報成 `auth: "failed"`（那會害人去重貼 secret）。見 ADR-025。

驗證：`npm test` 113/113、新測試確認有跑到且過、`tsc --noEmit` exit 0。`src/index.ts` 與 `test/upstream-errors.test.mjs` 已寫回專案，尚未部署（裝置無對外網路，`wrangler deploy` 要在有網路處跑）。

### 決策：plan C（見 ADR-026、ADR-027）

8 月點數已歸零、9/1 才重置。先不花錢也不改架構，靠 KV 靜態資料撐（ETA 停權中本來就 degraded 且有標記）。9/1 重置後用降頻 cron 觀察真實月消耗，再決定 A（留免費）或 B（升級銅級 200/月）。因為 GTFS 免費，留免費層其實相當可行（見 ADR-027），付費不是唯一解。已設 9/1 09:00（台北）排程提醒（trig_013BLnNWV24zo9JVbaJshLET，未綁裝置、雲端觸發，firing 時會先讀 `tbus-tdx-pricing` 與 `tbus-data-sources`）。

### 這一輪學到最貴的一課

點數不是照呼叫次數算，是照資料量算，而且不同服務類型費率天差地遠（GTFS 0 點、REST 基礎服務約 0.0075 點/MB）。在拿到「明細」逐服務的真實數字之前，我對「3 點約 3,000 次」的字面推論、以及對 cron 消耗的估算，方向都是錯的。收費規則要看實測明細，不要看首頁的約略說明。見 PRINCIPLES #30、#32。

---

## 2026-11-14　評估高公局交通資料庫（結論：現在不接）

使用者分享一篇用高公局資料重建 11/13 林口大塞車的分析，問能不能用在 T-Bus。

**先讀 code 再評估**（PRINCIPLES #1），抓到一個前提差異：T-Bus 只查
`/v2/Bus/.../City/` 市區公車，程式裡**完全沒有 `InterCity`**。但這不代表方向
死掉 —— 林口往台北的 981、936 是**新北市區公車**，確實走國道 1 號與台 64。
所以是「只覆蓋少數路線的一小段」，不是「毫不相關」。我一開始講成後者，過頭了。

結論：資料源本身很好（免費、免申請、CC BY 4.0 / 政府資料開放授權、歷史檔齊全），
但現在不該接。三個理由由重到輕：

1. **完全不能解 TDX 點數問題。** 點數是被公車靜態資料的量吃掉的，高公局給的是
   國道車流，兩件事沒有交集
2. **缺的不是資料，是路線幾何。** 要說出「981 會誤點，因為它要走的國道塞了
   26 公里」，必須知道 981 走國道的哪幾公里。T-Bus 只有站序，沒有道路幾何。
   那份幾何在 GTFS 的 `shapes.txt`，也就是 B″ —— **所以這是排在 B″ 之後的功能**
3. **就算接起來也修不了 ETA。** ETA 是 TDX 從業者系統拿到的數字，外部路況無法
   修正它，只能在 UI 加註

**沒量到的部分**：即時 feed 的實際資料量。`tisvcloud` 與 data.gov.tw 的動態
資料集頁都被 robots 規則擋住，抓取工具取不到，**不繞路**。已在評估文件第三節
標為未實測並附可自行量測的指令 —— 這個專案被「資料量」咬過兩次，不用猜的補。

產出 `docs/EVAL_FREEWAY_BUREAU.md`。推薦先 C（存檔、排在 B″ 之後），
有興趣再 A（拿它做一次分析，順便產出「通勤路線一週有幾天因國道壅塞而嚴重誤點」
這個數字，用來決定該功能值不值得做）。

---

## 2026-11-14　停擺三個月後收尾：部署 ADR-025，並確認「每月只能用四五天」

### 先驗狀態，不信文件

文件寫「已 commit、113 測試過」。測試是真的（113/113、typecheck 乾淨），
**但「已 commit」是錯的** —— `git status` 顯示這四個檔從八月到現在都沒進版控：

```
 M cloudflare-worker/src/index.ts              ← ADR-025 的 /health 分類
 M cloudflare-worker/src/tdx-endpoints.ts      ← 08-23 的改動
 M cloudflare-worker/test/upstream-errors.test.mjs
 M cloudflare-worker/test/warm-cities.test.mjs
```

最後一個 commit 是 `c2f5344 docs: 記錄 08-23 的進版控` —— **文件進了版控，code 沒有。**
也就是說 ADR-024 當時部署上線的 code，在 git 裡並不存在。
（文件自己說「已 commit」而實際沒有，這正是 PRINCIPLES #6「驗證指令本身也要驗證」
的同一類問題：**文件裡的狀態宣稱也要驗證，不能當成事實引用。**）

### 已部署

Version `645f3e16`。

### ADR-025 的分類第一次在線上派上用場，而它一上線就說了實話

```json
{"ok":false,"source":"tdx",
 "tdx":{"configured":true,"auth":"rejected","reason":"credentials_rejected",
        "note":"TDX 以 unauthorized_client 拒發 token。此回應無法區分兩種情況：
                (1) client secret 設錯；(2) 基礎會員每月虛擬點數（3 點/月）用盡、
                金鑰被停權（月初重置）。請到 TDX 會員中心的點數用量確認是哪一種。",
        "error":"400 {\"error\":\"unauthorized_client\"}"}}
```

這個訊息沒有挑一個原因講死，而是誠實模稜並指出去哪裡確認（PRINCIPLES #33）。
**如果當初寫成 `auth: "failed"`，現在看到的會是「憑證錯了」—— 一個會害人去改 secret 的錯誤結論。**

附帶一個操作上的提醒：`/health` 回非 2xx，所以 PowerShell 的 `Invoke-WebRequest`
會丟 WebException。**那是正確行為，不是指令壞掉**，內容仍在 `.Content` 裡。

### 真正的發現：這個服務現在每個月只能用四五天

算術（數字來自 ADR-027 的實測）：

| | |
|---|---|
| 免費層預算 | 3 點/月 ≈ 400 MB ≈ **13 MB/日** |
| cron 實測消耗 | **85 到 100 MB/日**（超標 6.5 到 7.7 倍） |
| 月初重置後能撐多久 | **約 4 到 5 天** |

而 cron 從八月到現在**每小時照跑、從沒降頻**。所以九月以來很可能每個月都是同一個循環：
月初重置 → 四五天內燒光 → 停權 → 空轉到下個月。今天是 11/14，狀態符合這個推論。

⚠️ **這是推論，不是事實。** 真正的因（secret 錯 vs 點數用盡）只有 TDX 會員中心的
點數用量頁能確認，而那需要使用者登入。

### 時間窗：12/1 之前要把 cron 修好

停權期間打不到 TDX，所以**現在無法驗證任何修法有沒有效**。
但也正因為停權，現在改 cron 不會有任何風險。

- 現在到 11/30：金鑰停權，改 code 可以，驗不了
- **12/1 點數重置**：若 cron 沒改，四五天內會再燒光一次
- 12 月：才有機會量真實月消耗，回填 ADR-027

所以 cron 降頻的截止時間是 **11/30**，不是「有空再做」。

### 降頻一項夠不夠？按 ADR-027 的數字是不夠

預熱頻率現在是每個縣市約 4.2 次/日（24 班 × 3 城市 ÷ 17 縣市）。
降到 1x/24h 是除以 4.2 → 約 20 到 24 MB/日，**仍超標 1.5 到 1.8 倍**。

ADR-027 已經寫過這一點，並指出要再不預熱「路線站序」（`StopOfRoute`，單項最貴）
才有機會壓進 13 MB/日 —— 但**各單項各佔多少 MB 沒有實測數字**，
所以「降頻 + 砍 StopOfRoute 到底夠不夠」目前算不出來，只能等 12 月量。

## 2026-11-14 續　進版控：四個檔躺了三個月，而文件支線分岔了

### 文件說「已 commit」，實際沒有

`git status` 顯示四個檔從八月到現在都沒進版控，包含剛部署的 `index.ts`。
最後一個 commit 是 `c2f5344 docs: 記錄 08-23 的進版控` —— **文件進了版控，
code 沒有。** ADR-024 當時部署上線的 code，在 git 裡並不存在。

文件裡的狀態宣稱也要驗證，不能當成事實引用。

### 差一點用一次 commit 刪掉 08-23 那場工作

比對 `git diff` 發現工作區與 HEAD 的文件分岔：同樣的 ADR-024 / ADR-025 與
PRINCIPLES #28-30 兩邊內容完全不同，而且工作區**整個少了 08-23 的 WORKLOG 一節**。

怎麼發現的：不是靠讀檔案，是靠

```
git diff docs/ADR.md | grep "^-### "
```

它明確列出兩條被刪除的標題。**`--stat` 的「60 +++--」看不出有東西被刪，
標題層級的 diff 才看得出來** —— 就是 PRINCIPLES #35 講的「看 diff 的形狀」，
而那條原則本身就是這次差點被刪掉的三條之一。

合併方式見 ADR-030：被蓋掉的那一支接到尾端改編號（ADR-028/029、#35-37），
WORKLOG 的 08-23 整節按時序插回，**現有編號一條都不動**，所以既有交叉引用
全部仍然有效。救回的內容是用程式從 `git HEAD` 直接取段落，不手打重抄。

另外補回兩處我自己差點漏掉的：
- WORKLOG 的「清理」小節恢復 08-23 標記的已完成狀態（含 `taipei-stops.json` 註記）
- ADR.md 是按日期分組的，救回的區塊一開始被我全塞進 08-25 那組，分組會說謊。
  已補上 `## 2026-08-23` 與 `## 2026-11-14` 兩個分組

最後用 `comm` 把「被刪的標題」對「新增的標題」逐條核對，確認剩下的全是改編號
或改標題，**沒有任何內容損失**。

### 四筆 commit，兩個 remote 同步

```
4eaf5e0  feat(worker): cron 先補 KV 缺完整版的縣市（ADR-024）
13045e6  feat(worker): /health 區分「憑證錯」與「點數用盡停權」（ADR-025）
2f374c8  docs: 救回被文件支線蓋掉的 08-23 工作，並記錄 11-14 收尾（ADR-030）
c82a075  docs: 高公局交通資料庫對 T-Bus 的可行性評估
```

git 在 device shell 的坑：commit 要刪自己的 `.lock`，而該 shell 預設不能刪檔 ——
先取得刪除授權才不會在 `.git` 下留 lock 讓後續指令壞掉。身分沿用 repo 既有
commit 的作者，用 `-c` 傳參數，不改 `.git/config`。

### 取捨：編號可查找 > 日期可閱讀

ADR.md 的日期分組現在是 `08-20 → 08-21 → 08-25 → 08-23 → 11-14`。要讓日期順，
就得讓編號亂（028/029 會夾在 026/027 之間）。ADR 是編號登記簿，**按號找得到
比按日讀得順重要**。

---

## 2026-11-14 續　cron 降頻：把「每月只能用四五天」修掉（ADR-031）

### 槓桿不是我以為的那個

一開始推薦「降頻 + 預熱清單縮到北北桃」，算出 3.5 到 4.2 MB/日、有三倍邊際。

**那個數字是錯的。** 我把 85 到 100 MB/日 除以「17 縣市 × 4.2 次」得到每次
約 1.2 到 1.4 MB，然後**假設各縣市平均**。但台北站牌 `$select` 後實測 **9.54 MB**
就擺在同一份文件裡，而北北桃剛好是最貴的三個。照實測重算，光站牌就約
19 到 20 MB/日，**仍然超過 13 MB/日**。

只用唯一實測過的總量重推：

| | |
|---|---|
| 全 17 縣市跑完一輪 | 85 到 100 ÷ 4.2 = **20 到 24 MB** |
| 月預算 | 400 MB |
| 跑得起幾輪 | 400 ÷ 22 ≈ **16 到 20 輪/月** ≈ 每 1.5 到 1.9 天一輪 |

**真正的槓桿是 TTL。** `TTL_CITY_STOPS` 原本是 24 小時，而那個數字從來沒有
推導過 —— 只是「一天」。配上每小時一班的 cron，等於每天抓 4.2 次去維護一份
只需要抓 1 次的資料。

TTL 拉到 7 天 → 每月約 4.3 輪 → **86 到 103 MB/月，對 400 MB 有 3.9 到 4.7 倍邊際**，
而且 17 縣市都保得住。

### 使用者選了 TTL 7 天 ＋ 縣市清單也縮（兩者疊加）

縮清單不是預算需要，是額外邊際。但實作時發現**它會讓情況變更糟**：

`WARM_CITIES` 縮到 3 個、而 `CITIES_PER_RUN` 也是 3，`orderedWarmTargets` 會用
輪替表把名額填滿 → **每小時重熱全部 3 個縣市 = 24 次/日**，比縮之前的 4.2 次
更糟。縮清單的效果是負的，而且看起來像有在做事。

所以「只補缺、輪替表退為 fallback」不是選配，是必要前提。→ PRINCIPLES #38

### 四條改動

| | 改什麼 |
|---|---|
| ① | `TTL_CITY_STOPS` / `TTL_STATIC_ROUTES` 24h → **7 天**（註解裡寫清楚算式） |
| ② | `WARM_CITIES` 17 → **北北桃 3 個**，其餘走 lazy（ADR-023 鋪的路） |
| ③ | 預熱**只補缺**；`citiesToWarm` 降為「KV 盤點不出來」時的 fallback |
| ④ | 刪掉 `orderedWarmTargets`（③ 之後是導出的死 code） |

沒缺的那幾班現在會印：`[cron] 本班無事可做：3 個縣市的完整版都還在有效期內（TTL 7 天）。0 個 TDX request。`

### 測試裡有 4 條綠燈在說謊

「每小時輪替」那節 6 條，2 條紅、**4 條綠的已經不再描述這個系統**：

- 「一天 24 班要涵蓋全部 **17** 個縣市」—— 清單只有 3 個，它過關但標題是假的
- 「每個縣市一天至少熱到 **2 次**，TTL 24h 才有餘裕」—— **跟新決策完全相反**
- 「6 都排在每天最前面幾班」、「跨小時應該換組」—— 都是舊設計的性質

紅的立刻看到會去處理，綠的會一直留著騙下一個人。整節重寫，並把「原本哪幾條
在說謊」寫進註解。→ PRINCIPLES #39

### 過程中弄壞過一次檔案

用 python 切 `describe` 區塊時以 `'\n});'` 定位，抓到的是**內層 `test(...)` 的
結尾**；第二次改用行為基準但 `j+1` 假設後面有空行，而那條是該 describe 的最後
一個 test，`j+1` 正是 `});` —— 把收尾括號刪掉了。

靠 `node --check` 立刻發現，`git checkout --` 還原重做。**這就是前一筆先把 code
進版控的好處** —— 有東西可以還原。

### 結果

**110/110**（新增 7 條、重寫 1 節、刪掉已被推翻的 6 條）。反證四輪：

- 輪替表又把名額填滿 → 2 紅
- TTL 改回 24 小時 → 1 紅
- 把「盤點不出來」當成「沒缺」→ 1 紅
- 清單加回 17 個縣市 → 2 紅

### 已部署

Version `97623ea9`。

⚠️ **現在無法線上驗證。** 金鑰仍在停權，cron 這幾班會去補 3 個縣市然後
失敗（`credentials_rejected`），KV 寫不進去。可以看的只有 cron log 確認
走的是新路徑（3 個縣市、不是輪替表填滿）。

真正的驗證在 12/1：第一班補完 3 個縣市，接下來 7 天應該每班都印
`本班無事可做`。

### 12/1 金鑰復活後的順序

1. 量真實月消耗，回填 ADR-031 與 ADR-027 —— **現在的 86 到 103 MB/月 是估算，不是實測**
2. `probe-select.mjs` 驗 `StopOfRoute` / `Route` 的 `$select`（那兩支從沒 `$select` 過，
   很可能有和站牌一樣大的空間）
3. 有了空間再決定要不要把縣市加回來

## 待辦與下次起手點（08-25 版，**已被文末 11-14 版取代**）

> 保留作為當時的紀錄。**現行待辦看本檔最後一節。**

### 一句話交接

TDX 基礎會員金鑰因月點數用盡（3 點/月）被停權至 8 月底，9/1 重置。`/health` 的停權分類已修好但尚未部署，cron 降頻與資料源決策留到 9/1。

### 立刻可做的驗證（不需要我）

- 打線上 `/health`：停權中回 503。**注意目前線上仍是舊訊息 `auth: failed`**，因為 `credentials_rejected` 修正尚未部署。部署後停權會顯示 `auth: rejected`。
- TDX 會員中心 → 使用統計：看當月點數是否已於 9/1 歸零。

### 未完事項（依優先級）

1. **部署 `/health` 的 `credentials_rejected` 分類**（已 commit、113 測試過，等有網路的機器 `wrangler deploy`；`src/index.ts` + `test/upstream-errors.test.mjs`）
2. **cron 降頻**：把預熱從每城市約 4x/日降到 1x/24h（對齊 KV TTL），並考慮不預熱「路線站序」（單項最貴）。目標壓到 13 MB/日 基礎服務以內
3. **中期評估把靜態站牌 / 路線改走免費 GTFS（B″）**，讓點數消耗幾乎歸零、免費層長治久安。見 ADR-027、`tbus-data-sources` 記憶
4. 沿用先前待辦：站名倒排索引預建、非六都搜尋（`MAJOR_CITIES` 因記憶體上限維持 6 個）

### 9/1 之後的起手

先確認點數已重置（`/health` 或後台），再做上面第 1 到 2 項，觀察一週真實月消耗，把數字回填 ADR-027 與 `tbus-tdx-pricing` 記憶，據以決定 A（留免費，短期降頻 + 中期 GTFS）或 B（升級銅級）。付費訂閱這一步請使用者自己在 TDX 後台完成。

---

## 待辦與下次起手點（更新於 2026-11-14，取代 08-25 版）

### 一句話交接

線上是 `97623ea9`，金鑰仍停權（這是點數用盡，不是憑證錯，`/health` 會講清楚）。
cron 已降頻但**驗不到** —— 唯一的驗證窗口是 **12/1 點數重置**，錯過要等 2027/1/1。

### 立刻可做的驗證（不需要我）

```powershell
cd C:\Users\USER\Documents\Cowork\T-Bus\cloudflare-worker
npx wrangler tail            # 一定要在這個目錄，根目錄沒有 wrangler.toml
```

整點看 cron log。現在金鑰停權，預期是**點名 3 個縣市然後失敗** ——
要確認的是「3 個縣市」（走新路徑），不是那個失敗。

12/1 之後同一條指令，預期變成每班印
`本班無事可做：3 個縣市的完整版都還在有效期內（TTL 7 天）。0 個 TDX request。`

### 未完事項（依優先級）

1. **⏰ 12/1 量真實月消耗** —— 窗口只有一次。順序：① 確認點數已重置
   （`/health` 的 `auth` 變 `ok`）② 讓它跑一週，量 TDX 後台的使用統計明細
   ③ **回填 ADR-031** —— 現在的 86 到 103 MB/月 是**估算不是實測**
2. **12/1 之後驗 `$select`** —— `StopOfRoute` / `Route` 到現在仍是 `?$top=9999`
   抓完整記錄，從沒 `$select` 過，很可能有和站牌一樣大的空間（28 MB → 9.54 MB）。
   欄位名打錯 TDX 直接 400 而假 fetch 攔不到，所以**一定要先跑
   `node scripts/probe-select.mjs`**（PRINCIPLES #23）
3. **B″ GTFS ingest** —— ADR-027 的中期主線，讓點數幾乎歸零。若第 1 項的實測
   顯示仍超標，這就從「候選」變成「必做」
4. **非六都搜尋** —— `MAJOR_CITIES` 因記憶體上限維持 6 個，新竹以南搜不到
   自己家的站牌。站名倒排索引預建是解法，但記憶體壓力已被精簡格式解掉一半，
   優先級看第 1 項的數字
5. **商用會員評估** —— 每分鐘 5 次撐不住多使用者。產品問題，不是工程問題
6. **高公局國道路況加註** —— 排在 B″ 之後（需要 `shapes.txt` 的路線幾何）。
   評估見 `docs/EVAL_FREEWAY_BUREAU.md`
7. **wrangler 版本** —— 專案 pin 4.125.0，最新 4.162.0。八月升 v4 踩過
   `compatibility_date` 落差的坑，要升就獨立一筆並重跑全部測試

### 本日產出檔案清單（`c2f5344..d3c280e`）

```
 cloudflare-worker/src/index.ts                  |  55 ++-   ADR-025（八月寫的，今天才進版控）
 cloudflare-worker/src/tdx-endpoints.ts          | 137 ++-   ADR-024 + ADR-031
 cloudflare-worker/test/upstream-errors.test.mjs |  32 +-    ADR-025
 cloudflare-worker/test/warm-budget.test.mjs     | 174 +++   【新增】ADR-031 的額度行為
 cloudflare-worker/test/warm-cities.test.mjs     | 194 ++-   ADR-024 + 重寫被推翻的那節
 docs/ADR.md                                     |  98 ++-   028/029 救回、030、031
 docs/EVAL_FREEWAY_BUREAU.md                     | 200 +++   【新增】高公局評估
 docs/PRINCIPLES.md                              | 128 ++-   #35-37 救回、#38、#39、#40
 docs/WORKLOG.md                                 | 492 ++--
 9 files changed, 1322 insertions(+), 188 deletions(-)
```

6 筆 commit：`4eaf5e0` `13045e6` `2f374c8` `c82a075` `6f4bea0` `f43baa5` `d3c280e`
（7 筆），origin 與 backup 皆同步到 `d3c280e`。

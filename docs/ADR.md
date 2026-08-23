# T-Bus 決策紀錄（ADR）

> 每列一個決策。**理由**寫的是當下的推導，**結果**寫的是實際發生了什麼（含事後打臉）。
> 決策會過期，理由不會 —— 之後要推翻某個決策，先看它的理由還成不成立。

---

## 2026-08-20

### ADR-001　否決 Mobility Database 作為資料源

| | |
|---|---|
| **決策** | 不採用，也不建立任何依賴 |
| **理由** | 台灣的 feed 全部是 2021 年的死資料（mdb-1276 苗栗、mdb-1277 台中、mdb-998/1073/1074/1083 公總各客運），來源是已停運的 TransitFeeds S3 快照，service date range 停在 2021-12-31。台灣沒有 GTFS-RT，也沒有 GBFS。它解決的是「跨國多城市」問題，T-Bus 的問題是「台灣單國」，不對盤 |
| **結果** | 成立。附帶發現 Transitland 有收 TDX 的 feed 而 MDB 沒有；MDB 把台灣標成 "Taiwan, Province of China"，要用 `country_code = TW` 或檔名前綴 `tw-` 才找得到 |
| **推翻條件** | MDB 開始收錄活的台灣 feed（例如接上 TDX） |

### ADR-002　採用 KV 三層快取（記憶體 → KV → TDX）

| | |
|---|---|
| **決策** | 啟用 `wrangler.toml` 裡註解掉的 KV binding，`tdxFetchCached` 改三層 |
| **理由** | 原本快取只在 module-scope `Map`，Cloudflare isolate 頻繁回收且多個平行，每個冷 isolate 首次被打到就要重抓整城市。那個 24h TTL 的實際壽命是 isolate 壽命 |
| **結果** | 成立且已線上驗證。第二次查詢 86ms vs 冷啟動 5,228ms。線上 KV namespace 確實有寫入 |
| **附帶約束** | 只有 `ttlSec >= 3600` 進 KV（KV `expirationTtl` 下限 60s）；KV value 存 `{d, e}` 封套帶絕對過期時間，讀回時記憶體 TTL 對齊剩餘壽命 |

### ADR-003　暫緩 TDX GTFS ingest（B″）

| | |
|---|---|
| **決策** | 不做。等 Q4 客運圖層或時刻表功能排進來再評估 |
| **理由** | ① 下載 436.8 MB 且**不支援 HTTP Range**，沒有只抓小檔的捷徑 ② Worker 記憶體上限 128 MB，Worker 內 ingest 完全出局 ③ ETA 一定得繼續走 REST（GTFS-RT 未上線），做完是兩條 pipeline 並存 ④ 價值主要兌現在 Q4 |
| **結果** | 待驗。**注意這個決策的理由被改寫過一次**：第一版理由是「436.8 MB / 單檔 2.84 GB 太大」，拆開檔案清單後發現 94% 是用不到的票價資料，`stops.txt` 只有 9.7 MB 就裝了全台 162,445 站，比北北桃三市的 REST JSON 還小。**大小不是問題，架構才是** |
| **關鍵數字** | `stop_id` 與 `StopUID` **100% 命中**（200/200），未來遷移風險已確認是低的；`parent_station` 填充率僅 4.4%，取代不了 `mergeStops.ts` |

### ADR-004　路線去重的鍵是 `routeId + direction`

| | |
|---|---|
| **決策** | 在 `getCityRouteIndex` 建索引時去重，同一站同 `routeId\|direction` 只留一筆 |
| **理由** | TDX 的 StopOfRoute 是「一條附屬路線一筆」，310 有 4 筆（310往板橋 / 310往士林 / 加基礎路線去返程），原本逐筆 push 讓卡片出現 4 次「310」 |
| **結果** | 成立，線上驗證 `TPE155271` 的 `1717` 從 4 條收斂成 1 條 |

### ADR-005　終點顯示車頭牌，站序最後一站當 fallback

| | |
|---|---|
| **決策** | 優先取 `/v2/Bus/Route` 的 `DestinationStopNameZh`（dir 0）/ `DepartureStopNameZh`（dir 1），拿不到才用 StopOfRoute 站序最後一站 |
| **理由** | 使用情境是「人站在站牌前看哪台車要來」，手上的參照物是車頭跑馬燈。310 的牌子寫「往士林」，站序最後一站卻是「捷運芝山站(福國)」 |
| **排除的選項** | 解析 `SubRouteName` 的「往X」—— 格式完全不統一：`310往板橋` / `5` / `1717(捷運台大醫院站發經捷運劍潭站經小油坑服務站)` |
| **結果** | 成立。線上 310 → 士林、中山幹線 → 天母。1717 沒有頭尾牌資料，正確退回站序終點「金山郵局」，fallback 機制如設計運作 |
| **成本** | 每城市多一支 API（`/v2/Bus/Route`），cron 每班從 6 個 request 變 9 個 |

### ADR-006　城市標籤用 `LocationCityCode` 而非 `City`

| | |
|---|---|
| **決策** | `LocationCity ?? CITY_CODE_TO_PATH[LocationCityCode] ?? City ?? ""` |
| **理由** | 實測 `/v2/Bus/Stop/City/Taipei` **根本不回 `LocationCity`**（原本的 code 讀的是不存在的欄位，所以永遠空字串）。而 `City` 是「業管單位」不是地理位置 —— 蘆洲總站 `City=Taipei` 但 `LocationCityCode=NWT`，實際在新北 |
| **結果** | 成立，線上 `city` 欄位有值 |

### ADR-007　`getStopDetail` 改查整城市索引

| | |
|---|---|
| **決策** | 移除原本帶 `$filter` 的 StopOfRoute 查詢，改查已快取的整城市索引 |
| **理由** | 那份索引已被 nearby 用過、有 24h 快取也進了 KV，查它是 0 個新 request，還順便拿到一致的去重與終點 |
| **結果** | 成立，少一個 TDX request |

### ADR-008　cron 預熱涵蓋 `citiesNear()` 的全部 17 縣市

| | |
|---|---|
| **決策** | 預熱清單 `WARM_CITIES` 涵蓋 17 個縣市，並與搜尋清單 `MAJOR_CITIES`（6 都）**分開維護** |
| **理由** | 只熱 6 都的話，使用者在新竹、苗栗、彰化等地開 App 必踩冷啟動（實測約 5 秒）且無任何錯誤訊息。但 `searchStopsByName` 會把清單每個城市的完整站點載進記憶體（一城約 4 MB），擴到 17 城會變 68 MB，逼近 Worker 的 128 MB 上限 |
| **結果** | 成立。有兩條測試守著：invariant 測試掃經緯度網格確認無遺漏；另一條斷言 `MAJOR_CITIES.length === 6` 並附上不能改的理由 |

### ADR-009　⚠️ TDX 個人會員限制是**每分鐘 5 次**，不是每小時 50 次

| | |
|---|---|
| **決策** | 以「任何 60 秒視窗內最多 5 次」作為所有設計的硬約束 |
| **理由** | 2026-08-20 實測，response header 直接寫著 `x-ratelimit-limit-minute: 5`、`ratelimit-reset: 18`。以 1 秒間隔循序打，第 6 次就 429 |
| **結果** | **這是本日最重要的發現。** 專案的 README、`tdx-client.ts`、`tdx-endpoints.ts`、`types.ts` 全都寫「50 req/hour」，那個數字沒有來源且從頭到尾是錯的，而整套快取設計是照著它做的。已全數更正 |
| **兩個方向都跟假設不同** | 每小時總量其實**寬 6 倍**（最多 300），但 burst **緊得多**。危險的是「打太快」不是「打太多」 |

### ADR-010　cron 改成每小時 3 城市 + 讀 header 主動讓路

| | |
|---|---|
| **決策** | `crons = ["0 * * * *"]`，每班 3 城市（9 request）；`warmCityStatic` 循序不併發；每發前讀 `x-ratelimit-remaining-minute`，剩餘 ≤ 3 就等視窗重置 |
| **理由** | 2026-08-20 第一次線上 cron 全面 429，根因是每城市 `Promise.all` 併發 3 個。與其猜間隔多久，直接用 TDX 回的真實剩餘量讓路。使用者的即時查詢永遠優先，預熱只吃剩下的 |
| **輪替設計** | 用 UTC 小時當 offset 在 17 個城市的環上滑動。`gcd(3, 17) = 1` 保證 24 小時內每個城市都輪到（約 4 次）。**用小時數而非比對 cron 字串** —— 字串對不上會靜默退回預設，不會有任何錯誤訊息 |
| **結果** | **已驗證。2026-08-21 實測線上 KV 有 51 個 key、17 縣市全涵蓋**（17 × 3 = 51，理論最大值）。部署後每小時的 cron 一路正常跑完 |

### ADR-011　`TTL_ETA` 從 15 秒改為 20 秒

| | |
|---|---|
| **決策** | 20 秒。前端 poll 間隔維持 10 秒不動 |
| **理由** | 15 秒 = 一個使用者每分鐘 4 次，佔掉 5 次額度的 80%，第二個使用者或 cron 一跑就 429。20 秒 = 每分鐘 3 次，留 2 次。20 秒也剛好對齊 TDX 自己的資料刷新頻率，再短只是拿到同一份資料。前端維持 10 秒 poll 的一半會命中 Worker 記憶體，不產生 TDX 呼叫 |
| **結果** | 待線上觀察 |
| **未解** | 這只是把懸崖往後推。每分鐘 5 次本質上撐不住多使用者，需要商用會員 |

### ADR-012　快取 TTL 不放 `wrangler.toml`

| | |
|---|---|
| **決策** | 刪掉 `CACHE_TTL_ETA_SECONDS` / `CACHE_TTL_STATIC_SECONDS` 兩個 var，TTL 只以常數存在 `src/tdx-endpoints.ts` 頂端 |
| **理由** | ① 沒有任何程式碼在讀它們，是死設定 ② 而且正在說謊（寫 15，實際 20）③ 改 var 一樣要 redeploy，沒有「不改 code 就能調參」的好處 ④ TTL 跟每分鐘 5 次的額度是綁在一起算的，數字跟推導理由拆開放很容易被隨手改壞 |
| **結果** | 成立 |

---

## 2026-08-21

### ADR-013　升級 wrangler 到 v4，`@cloudflare/workers-types` 一併升 v5

| | |
|---|---|
| **決策** | `npm i -D wrangler@4 @cloudflare/workers-types@5`，設定檔維持 `wrangler.toml` 不改 jsonc |
| **理由** | v3.114 內建的 runtime 停在 2025-07-18，會把宣告的 `compatibility_date = "2026-01-01"` 靜默降級，本機跑的不是線上會跑的版本，debug 時會誤導。types 必須一起升是因為 wrangler 4.125 的 peer 要求 `^5.x`，用 `--force` 繞過只會留下型別與 runtime 不匹配的地雷 |
| **結果** | 成立。降級警告消失，typecheck 乾淨，49/49 全綠，deploy 正常。專案沒有用到任何 v4 移除的設定或指令 |
| **不改 jsonc 的理由** | toml 在 v4 仍完整支援，換格式是純粹的 churn，沒有帶來任何好處 |

### ADR-014　⚠️ wrangler v4 的 KV 指令預設查本機，驗證線上一律加 `--remote`

| | |
|---|---|
| **決策** | 所有文件與檢查指令的 `kv key list` / `kv key delete` 都必須同時帶 `--namespace-id` 與 `--remote` |
| **理由** | v4 把 `kv` / `r2` 指令的預設從遠端改成本機。不加 `--remote` 查到的是 `.wrangler/state/` 的模擬資料，永遠是空的 |
| **結果** | **這是 ADR-009 那個坑的第二種形態。** 2026-08-20 是 `--binding` 指到 preview namespace，誤判「KV 完全沒生效」；升 v4 之後同一個誤判會透過預設值改變重演，而且連 `--namespace-id` 都救不了。已更新 `DEPLOY.md` 與 `WORKLOG.md` |
| **教訓** | 升級工具鏈時，**驗證指令的行為也可能改變**，不只是被驗證的程式 |

### ADR-015　cron 預熱每班實測約 4 分鐘，不是原估的 3 分鐘

| | |
|---|---|
| **決策** | 接受 4 分鐘，維持 `RESERVE_FOR_USERS = 3` 不調降 |
| **理由** | 保留 3 次給使用者代表預熱每個 60 秒視窗只能發 2 次，9 個 request 需要約 4 個視窗。調降 reserve 會讓預熱跑快一點，但使用者的 ETA 查詢就會開始撞 429 —— 那是本末倒置，預熱是為了服務使用者，不該反過來排擠他們 |
| **結果** | 本機實測 `3/3` 完成，約 4 分鐘。每小時一班，4 分鐘完全可接受 |
| **未解風險** | ~~超時不會留下任何訊息~~ → **已由 ADR-016 解決** |

### ADR-016　cron 預熱加截止時間保護與逐項耗時回報

| | |
|---|---|
| **決策** | 一班上限 10 分鐘。檢查點放在每支 API 之前。每個城市印出完成度與耗時，被跳過或截斷的城市一律明確警告 |
| **理由** | Cloudflare scheduled worker 超過 15 分鐘是**直接被砍、不留任何訊息** —— log 會停在「本班預熱 N 個縣市」，跟「還在跑」長得一模一樣。2026-08-21 就因為這個特性把正常執行誤判成無限迴圈。與其事後查不出來，不如自己先停下來並講清楚跳過了誰 |
| **10 分鐘怎麼來的** | 正常一班約 4 分鐘；最壞情況（使用者持續查 ETA、預熱每分鐘只推進 1 個）約 9 分鐘。10 分鐘留得住最壞情況。檢查點在每支 API 之前，最大超時 = 一次等待（≤60s）+ 一個 request，最晚約 11 分鐘結束，仍在 15 分鐘上限內。有一條測試同時守住這兩個邊界 |
| **編排搬到 tdx-endpoints.ts** | 新的 `warmScheduledCities` 從 `index.ts` 移到 `tdx-endpoints.ts`。它是 TDX 領域邏輯不是 HTTP 路由，而且這樣**不必為了測試在 `index.ts` 開後門**（`clearMemoryCache()` 那種做法不想再來一次） |
| **不能靜默砍工作量** | 有一條測試斷言 `completed + failed + truncated + skipped === cities.length`，每個城市都必須有下落。截斷與失敗分開記錄，因為「主動放棄」和「出錯」要用不同方式處理 |
| **結果** | 58/58 綠。反證做過兩輪：讓截止條件永遠不成立 → 1 條變紅；拿掉 skipped 記錄 → 3 條變紅 |

### ADR-017　驗證用的計數指令要用 `(...).Count`，不能用 `Measure-Object`

| | |
|---|---|
| **決策** | 所有「數 KV key」的指令一律寫成 `(... \| ConvertFrom-Json).Count` |
| **理由** | PowerShell 5.1 的 `ConvertFrom-Json` 把 JSON 陣列當成**單一物件**往下傳、不展開，所以 `\| Measure-Object \| % Count` 永遠回 1，跟實際筆數無關。PowerShell 7 才會展開 |
| **結果** | 2026-08-21 被這個騙過：實際 51 個 key，指令回報 1，一度以為 KV 或 cron 壞掉。**跟 wrangler v4 無關**，這條指令從交付那天就是壞的 |
| **教訓** | 這是 ADR-014 的第三種形態。前兩種是「參數指錯目標」（`--binding`）與「預設值改變」（v4 的 `--remote`），這次是**語言層的坑**。共同點：**驗證指令本身從來沒有被驗證過**。已補進 `PRINCIPLES.md` 原則 6 |
| **附帶** | `1` 比 `0` 危險 —— 回 `0` 會立刻懷疑指令，回 `1` 看起來像「有東西只是不多」，會把懷疑導向錯誤的方向 |

### ADR-018　`/health` 真的去換 token，並區分「憑證錯」與「被限流」

| | |
|---|---|
| **決策** | `/health` 呼叫 `getTdxToken()` 實際驗證。憑證錯 → 503 `auth: "failed"`；被限流 → 503 `auth: "unverified"` + `reason: "rate_limited"`；正常 → 200 `auth: "ok"`；沒設憑證（mock）→ 200 |
| **理由** | 舊版只檢查兩個環境變數非空。2026-08-20 憑證貼錯欄位、線上一路 `invalid_client` 時，它照樣回 `source: tdx` 說一切正常，把排查方向整個帶偏，最後靠 `wrangler tail` 才找到真相。**一個只會說好話的健康檢查，比沒有健康檢查更糟** |
| **為什麼要分兩種失敗** | 第一版把 429 也寫成 `auth: "failed"`，上線第一次呼叫就回報「憑證壞掉」—— 實際上憑證好好的，只是 token endpoint 撞到限流。**指控一個沒被驗證過的憑證，跟說謊沒有兩樣**，而且會把人導向完全錯誤的排查方向 |
| **額度保護** | 額度已知見底時直接不驗證、回 `unverified`，不為了健康檢查跟使用者的查詢搶最後一次 |
| **推翻了一個推測** | 我原本在註解寫「auth endpoint 獨立於每分鐘 5 次額度，成本幾乎是零」。**沒驗證就寫，而且是錯的** —— 換 token 也吃額度，線上第一次呼叫就撞 429。註解已改成實測結果 |
| **未做** | 沒有把 token 回應的 rate limit header 記進共用狀態。token endpoint 與 API 是否同一個額度桶未經驗證，混在一起記會讓預熱的讓路邏輯拿到錯的數字 |
| **`rateLimit` 不回 `null`** | 冷 isolate 沒有額度資料時回 `{ known: false, note: ... }` 而不是 `null`。`null` 含糊 —— 可能被讀成「沒有限制」而不是「還沒有資料」。**含糊的值比錯的值更難查**：錯的值會讓你懷疑，含糊的值會讓你往錯的方向想 |
| **結果** | 線上驗證 `auth: ok`、`rateLimit.known: false` 帶說明。73/73，反證確認過（把 429 併回 failed → 1 紅；`rateLimit` 退回 `null` → 2 紅） |

### ADR-019　上游全掛回 502，部分失敗在回應裡講清楚

| | |
|---|---|
| **決策** | 所有城市都抓不到站點 → 丟 `UpstreamUnavailableError` → **502**。部分失敗照常回資料，但在回應加選填的 `partial` 欄位 |
| **理由** | 2026-08-20 憑證錯時，API 回的是 HTTP 200、20 筆站牌、routes 全空。從回應完全看不出上游有問題，前端也分不出「附近真的沒站牌」與「TDX 掛了」 |
| **兩種降級要分開講** | `failedCities` = 這些縣市的站牌**完全不會出現**；`degradedCities` = 站牌在，但 routes / 終點 / ETA 是空的。後者正是 8/20 看到的症狀，以前跟「這些站真的沒公車」在回應上一模一樣 |
| **向後相容** | 全部正常時不會有 `partial` 欄位，前端不改也不會壞，只是拿不到這個資訊 |
| **部分失敗不回錯** | 拿得到一半比什麼都沒有好。只有「全掛」才是錯誤 |
| **結果** | 71/71，三輪反證都確認過（拿掉丟例外 → 3 紅；拿掉 degraded 記錄 → 1 紅） |

### ADR-020　TDX 網路呼叫的閘門下在 client 層，不改呼叫端的 `Promise.all`

| | |
|---|---|
| **決策** | 在 `tdx-client.ts` 加一個 promise 佇列，序列化**實際打到 TDX 網路**的呼叫。呼叫端（`searchStopsByName` 6 城市、`searchNearbyStops` 3 城市、`decorateWithRoutesAndETAs`）維持 `Promise.all` 不動 |
| **為什麼不改呼叫端** | ① **修錯地方**：搜尋要 6 個城市就是 6 個 request，循序打完仍在同一個 60 秒視窗內，6 > 5 照樣有一個 429 ② **讓正常情況變慢**：KV 命中時併發是對的，KV 讀不吃 TDX 額度，改循序等於讓 6 個 4MB 的讀取排隊。而 cron 讓 17 縣市 24 小時都熱著，**KV 命中才是常態** |
| **閘門位置的好處** | 共用一層 —— nearby / search / 路線索引 / ETA batch / cron 預熱全都自動受惠，不用一處一處改。KV 命中的路徑完全不進佇列 |
| **⚠️ 不是萬靈丹** | 6 個城市全 miss 時仍會有一個 429。差別是「有秩序地失敗一個」而不是「一次噴 6 個」，而且失敗會回報成 `partial.failedCities`（ADR-019）不再靜默。真正的解法是把站名索引預建丟 KV，讓搜尋只讀一個小 key —— 那同時解掉 24MB 記憶體與非六都搜尋兩個問題 |
| **關鍵實作細節** | `tdxGate = run.then(() => undefined, () => undefined)` 這行把成功與失敗都中和掉，讓佇列永遠是 resolved。少了它，一個失敗的呼叫會讓整條鏈變 rejected，後續全部不執行（反證確認：拿掉會讓 6 個測試變紅、三個測試檔整個掛掉） |
| **結果** | 78/78。反證三輪：拿掉閘門 → 4 紅；閘門誤攔 KV 路徑 → 大量測試崩潰；拿掉中和 → 6 紅 |

### ADR-021　濫用防護分兩層：IP 限流擋量，client 層護欄封頂 TDX 損害

| | |
|---|---|
| **決策** | ① Cloudflare Rate Limiting binding，每 IP 60 次/60 秒，檢查在所有 handler 之前 ② `tdxFetchCachedStaleOk`：TDX 餘額 ≤1 時不再刷新，改回最多 2 分鐘內的過期快取並標記 `stale` |
| **為什麼一層不夠** | 被打時燒掉的是**三種不同預算**，IP 限流只保護得了兩種：Cloudflare 請求（10 萬/日）與 KV 讀取（10 萬/日）。**TDX 的每分鐘 5 次擋不住** —— ETA 的快取 key 是站牌清單，把 lat/lon 稍微變一下就是不同 key、一次新的 TDX 呼叫，**十幾組座標就能在單一 colo 的 60 次限額內把 TDX 那分鐘打光**。而且 binding 的計數器是 per-colo，分散來源還會拿到多份額度 |
| **為什麼回過期資料而不是 503** | 站牌與路線都在 KV 裡好好的，只有 ETA 拿不到。整個請求回 503 等於把能給的也不給。2 分鐘是刻意的上限 —— 公車 ETA 再舊就沒有參考價值，寧可不給 |
| **降級一定要標記** | `/eta` 回 `stale: true` + `staleAgeSec` + `staleReason`；`nearby` / `search` 回 `partial.etaStale`。不標的話使用者會以為公車真的還有那麼久 |
| **限流器故障要放行** | binding 自己壞掉不該讓整個服務不可用。有測試守著 |
| **結果** | 87/87。線上實測：打 75 次不存在的路徑得到 `404 x 61` / `429 x 14`（設定 60/60s，61 是計數邊界的正常誤差）。三輪反證確認過 |
| **未做** | `*.workers.dev` 上沒有 WAF 可用（WAF 規則掛在自有 zone）。要更強的邊緣防護需要自訂網域 |

### ADR-022　城市站牌改「`$select` + `$skip` 分頁 + array-of-arrays」，KV 前綴升 v2

| | |
|---|---|
| **決策** | `getCityStops` 不再是一發 `$top=9999`，改成：`$select` 只要 9 個欄位 → `$skip` 每頁 10,000 分頁抓完 → 壓成 array-of-arrays 才進快取。`KV_PREFIX` `tdx:v1:` → `tdx:v2:` |
| **起因** | 做站名索引預建時順手量了一下，發現 `/v2/Bus/Stop/City/Taipei?$top=9999` **剛好**回 9,999 筆。剛好等於上限就是截斷的信號 |
| **實測損害**（`scripts/measure-truncation.mjs`） | 台北真實 **28,742** 站，我們只看到 9,999 → **漏 65%**；台中 **14,050** → 漏 29%；花蓮 350，沒事。`StopOfRoute`（1,239）與 `Route`（415）都沒截斷，不用動 |
| **為什麼一直沒被發現** | TDX 不報錯，回滿一頁跟回完整資料長得一模一樣；而且我們的快取**還會把這份殘缺資料存 24 小時**，等於自己把錯誤放大。從專案第一天就是這樣 |
| **為什麼兩件一起做** | 資料補完等於量變三倍。若還存 TDX 原始回應，台北一個城市就 12 MB 起跳，六都搜尋在 128 MB 的 isolate 裡很危險。壓成 array-of-arrays 之後每筆 **122 bytes**，台北 **3.36 MB** —— 對照原本（截斷過的）4.04 MB，**資料完整了體積反而更小**。六都搜尋的記憶體從約 24 MB 降到估 12 到 13 MB |
| **順帶少做一件事** | 原本規劃的「倒排站名索引」因此暫時不需要 —— 記憶體壓力已經被這個改動解掉一半 |
| **代價** | 每個城市的站牌從 1 個 request 變成 1 到 3 個。一班 cron 從 9 個變 9 到 15 個 request，約 5 到 8 分鐘，仍在 `WARM_DEADLINE_MS`（10 分鐘）內；真的來不及會被截止保護擋下並列出跳過的縣市 |
| **舊 key 怎麼辦** | 放著自然過期。TTL 是 24 小時，v2 上線後沒有人會讀 v1，一天內自己消失。特地寫清理腳本去刪 51 個 key 不划算 |
| **順手改掉的** | `stopCityLabel` 拿掉 `LocationCity` 分支。理由：`$select` 只放實際回應裡看過的欄位名（打錯 TDX 直接 400），而 `LocationCity` 從沒在實際回應裡出現過，所以線上永遠拿不到 —— 留著就是一段假裝會用到的死分支，而且它會讓不同縣市一下回中文一下回英文代稱 |
| **結果** | 94/94（新增 7 條）。反證三輪：① 拿掉分頁（一頁就 return）→ 3 條紅，含「剛好一頁滿」那條 ② 拿掉壓縮（直接存原始物件）→ 4 條紅 ③ 把不存在的 `LocationTown` 加回精簡格式 → 2 條紅 |
| **部署前的 probe 抓到一件事** | `$select` 裡的 `LocationTown` 讓 TDX 回 **400**：`odata語法錯誤: No property or field 'LocationTown' exists in type 'BusStop'`。**那個欄位根本不存在** —— 也就是 `BusStop.town` 從專案第一天起就永遠是空的，只因為它是 optional，前端看起來像「這一站剛好沒有行政區」。已從 `STOP_SELECT`、`TdxStopRaw`、精簡格式（9 欄降 8 欄）一併移除，`types.ts` 的 `town?` 保留但註記清楚它走 TDX 永遠不會有值 |
| **這件事的價值** | 這是**單元測試永遠抓不到**的一類錯：測試的 `fetch` 是假的，`$select` 語法對不對只有真的 TDX 說了算。`scripts/probe-select.mjs` 現在多打第三發不帶 `$select` 的請求，印出 `BusStop` 的完整欄位清單 —— 以後要加欄位先看那一份，不要照著型別定義猜 |
| **`BusStop` 的完整欄位**（2026-08-21 實測，不帶 `$select`） | `StopUID` `StopID` `AuthorityID` `StopName` `StopPosition` `StopAddress` `Bearing` `StationID` `City` `CityCode` `LocationCityCode` `UpdateTime` `VersionID` —— **一共 13 個，沒有任何行政區欄位**。要加欄位進索引前先看這一份 |
| **有沒有值得補進索引的** | 沒有。`StopID` 我們用 `StopUID` 就夠；`StationID` 是把同站的不同方向「合起來」，不是拿來分辨同名站；`UpdateTime` / `VersionID` 是版本資訊，即使不 `$select` TDX 也照回，但壓縮時就丟掉了。**維持 8 欄** |
| **順帶再確認一次 ADR-006** | probe 回的第一筆就是 `TPE10000 蘆洲總站`：`City=Taipei` 但 `LocationCityCode=NWT`。業管在北市、實際在新北，`LocationCityCode` 優先是對的 |
| **⚠️ 部署前必做** | `node scripts/probe-select.mjs`（3 個 request）。看到兩個 `HTTP 200` 才能 `npm run deploy`。2026-08-21 已通過 |

> **ADR-022 的一部分已被 ADR-023 修正。**「使用者路徑也分頁」這個隱含決定
> 在線上造成 106 秒與 502，見下一條。`$select`、精簡格式、KV 升 v2 這三件維持不變。

### ADR-023　使用者路徑不分頁：完整性交給 cron，使用者拿第一頁 + 誠實標記

| | |
|---|---|
| **決策** | `getCityStops`（使用者路徑）**最多打一個 TDX request**，只抓第一頁，並回報 `partial.truncatedCities`。分頁只發生在 cron 的 `warmCityStatic` → `refreshCompute`，那裡有讓路機制與 24 小時 TTL |
| **起因** | ADR-022 上線後第一次線上量測：一次 `/search` 花 **106 秒**、回 **HTTP 502**、六都全滅。這是 ADR-022 直接造成的退化 |
| **根因一：算術** | 冷快取的一次 `/search` 要 fan-out 6 個城市，分頁後需要 **10 到 20 個 request**，而 TDX 每分鐘只有 5 次 —— **在額度上不可能在單一請求內完成**。改動前是 6 vs 5，卡在邊緣、偶爾掉一個城市，一直被 cron 預熱掩蓋著沒被發現 |
| **根因二：進度會蒸發** | `fetchAllCityStops` 只要有一頁撞 429 就整城 throw，**前幾頁花掉的額度連同資料一起消失**。六都在同一個閘門裡交錯排隊，每個城市都可能死在最後一頁 → 全滅。106 秒不是卡住，是真的在抓資料然後把成果丟掉 |
| **為什麼是「第一頁 + 標記」而不是「每頁各自快取」** | 每頁各自快取（讓進度單調遞增）能止血，但單一冷請求還是要 10 個 request，還是慢。這不是把問題解決，是把它變慢。第一頁方案讓「冷啟動拖垮使用者請求」在架構上不可能發生 |
| **使用者實際拿到什麼** | 台北 10,000 站 —— **就是這個專案至今一直在給的量**。不是退步，是回到原狀，再由 cron 在當天升級成 28,742 |
| **三種降級要分開講** | `failedCities`（完全沒有）、`truncatedCities`（有但只有第一頁）、`degradedCities`（站牌在、路線/ETA 缺）。合併成一個欄位前端就分不出來該顯示什麼 |
| **小縣市的例外** | 第一頁不滿 10,000 就代表「這個城市本來就這麼小」（花蓮 350 站），直接升格寫進完整版 key，不標 truncated，也不會每小時被重抓 |
| **`getStopDetail` 的例外** | 第一頁找不到那一站**不能直接回 404**（台北第一頁只裝得下三分之一），會變成「搜尋列得出來的站，點進去說不存在」。這時補完整個城市：單一城市最多 4 個 request（第一頁 + 重抓 3 頁），不是 fan-out，額度算得過來，而且補完會寫進完整版快取 |
| **刻意不省的那一個 request** | 補完時第一頁會被重抓一次。要省就得把先前那頁傳進去，於是快取裡混著兩個時間點的資料。為了省一個 request 換來這種不一致不划算 |
| **結果** | 98/98（新增 5 條）。反證四輪：① 使用者路徑改回分頁 → 2 紅 ② 不標 truncated → 3 紅 ③ 詳情不補完整 → 1 紅 ④ 小縣市不升格 → 4 紅 |
| **我的判斷失誤** | 寫 `fetchAllCityStops` 時只算了 cron 那條路徑的額度帳，沒算使用者路徑。測試全是假的 fetch，量不到「10 個 request 對上每分鐘 5 次」。見 PRINCIPLES #25 |

---

## 2026-08-23

### ADR-024　行尾規則寫進 `.gitattributes`，不依賴 `core.autocrlf`

| | |
|---|---|
| **決策** | 加入 `.gitattributes`，內容 `* text=auto` 加上二進位副檔名的明確標記。不改 `core.autocrlf` |
| **起因** | 兩天的工作要進版控，`git diff --stat` 顯示 39 檔、+7,898 / −6,344。形狀不對：幾乎每個檔案的增刪行數都對稱，連跟本次主題無關的 `taiwanHolidays.ts`、`dictionaries.ts` 都在列 |
| **根因** | 本 repo 的 `core.autocrlf` **未設定**，也沒有 `.gitattributes`。initial commit 存的是 LF，工作區的 `src/**` 是 CRLF，git 不做轉換 → 每一行都算改過。實測 `--ignore-cr-at-eol` 後只剩 13 檔、+2,432 / −878 —— **26 檔是純行尾翻動，5,400 行雜訊** |
| **為什麼不是設 `core.autocrlf`** | 那是**機器層級**設定，不隨 repo 走。換一台機器、或多一個協作者，同一個病會再犯一次。`.gitattributes` 讓規則跟著 repo，與各機器的設定無關 |
| **意外的好處** | 檔案放上去之後 `git diff` **立刻從 39 檔降到 13 檔** —— git 現在會先正規化再比對，所以連 `git add --renormalize` 的正規化 commit 都不必做 |
| **一併補的 `.gitignore`** | `spike-out/`（含 436.8 MB GTFS zip）、`dist-test/`、`cloudflare-worker/taipei-stops.json`（4.04 MB TDX 原始傾印，無任何程式引用） |
| **結果** | 六筆 commit 全部乾淨，最後 `git status --short` 為空。姊妹專案 mini-taiwan-pulse 事後也補了同一份設定 |
| **推翻條件** | 無 |

### ADR-025　進版控切六筆，wrangler v4 不獨立成筆

| | |
|---|---|
| **決策** | 兩天的工作切成六筆：行尾與忽略規則／worker 核心＋wrangler v4／前端配合／測試／量測腳本／文件 |
| **為什麼不是一筆** | 39 檔、25 個新檔一起 commit 等於沒有歷史。之後要 `git bisect` 或回頭問「這個判斷是哪來的」都無從查起 |
| **為什麼 wrangler v4 併回 worker 那筆** | 原本規劃是七筆，v4 升級獨立。但 `wrangler.toml` 的 v4 語法與 worker 程式碼**互為前提** —— 先 commit 程式碼會缺 binding，先 commit 設定會對不上舊版 wrangler。拆開會留下**中途 checkout 建不起來的 commit**。寧可一筆大一點（2,401 行），也不要留下無法驗證的歷史 |
| **切分的依據** | 「這一筆單獨 checkout 出來，能不能建起來、能不能理解」。不是依檔案數量或行數平均分配 |
| **結果** | `516732e..1cbca2f`，origin 與 backup 皆同步 |
| **推翻條件** | 無 |

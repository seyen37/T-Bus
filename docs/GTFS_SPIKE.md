# TDX GTFS Spike — 中期結論

> 日期：2026-08-20
> 前置文件：`docs/EVAL_MOBILITY_DATABASE.md`
> 狀態：**未改動任何現有 code**，只新增一支唯讀分析腳本 `scripts/gtfs-spike.mjs`

---

## ⚠️ 先更正：我上一份報告的前提有錯

上一份報告推薦 Option B 的主要理由是：

> 「站牌、路線這些靜態資料用 REST API 一筆一筆撈是最貴的做法，改吃 GTFS 可以把 50 req/hour 的額度留給 ETA。」

**讀完 `cloudflare-worker/src/tdx-endpoints.ts` 之後，這個理由不成立。** 你早就做完這個優化了：

| 位置 | 實際行為 |
|------|---------|
| `getCityStops()` | `/v2/Bus/Stop/City/{city}?$top=9999`，**一次抓整個城市**，cache 86400s |
| `getStopToRoutesIndex()` | `/v2/Bus/StopOfRoute/City/{city}?$top=9999`，一次抓完反轉成索引，cache 86400s |
| `searchNearbyStops()` | 走記憶體 haversine，註解寫得很清楚：「同區域第二次以上的 nearby 請求：**0 TDX call**」 |
| `searchStopsByName()` | 同樣走 city-stops cache，0 TDX call |

也就是說「一次抓一大包、之後查記憶體」這件事，REST 層已經在做了。換成 GTFS 並不會多省任何額度。

抱歉，這是我沒先讀 code 就寫評估的疏忽。**規則：以後評估既有專案的架構改動，一律先讀相關 source，再寫 trade-off。**

---

## 但瓶頸確實存在，只是位置不一樣

真正在燒額度的不是「資料格式」，是**快取沒有持久化**。

證據（三處互相印證）：

1. `tdx-client.ts` 的 `memoryCache` 是 **module-scope 的 `Map`**，註解自己寫了：「跨 isolate 不共用 — Cloudflare Workers 有多 isolate 平行」
2. `wrangler.toml` 第 19-22 行，KV namespace **整段被註解掉**（`# [[kv_namespaces]] ... # binding = "CACHE"`）
3. `types.ts` 第 60 行，`// CACHE?: KVNamespace;  // v2 啟用`
4. `index.ts` 只有 `fetch` handler，**沒有 `scheduled`**，也沒用 Cache API

後果：Cloudflare isolate 會被頻繁回收，而且同時有多個 isolate 平行服務。**每一個冷 isolate 第一次被打到，就要重抓一次整城市站點（`$top=9999`）＋ 一次 StopOfRoute。** 雙北就是 4 個 request。這才是 50 req/hour 真正被吃掉的地方，而且它跟你用 REST 還是 GTFS 完全無關。

那個 24h TTL 現在的實際壽命，是 isolate 的壽命，不是 24 小時。

---

## GTFS 這條路本身的實測發現

### 發現 1：TDX 的公車 GTFS **沒有分縣市**（決定性）

從 [GTFS 服務 OpenAPI spec](https://tdx.transportdata.tw/api-service/swagger/gtfs/7eeb6468-9935-4f12-be82-b2224bda3879) 查證，整份 spec 只有兩個 endpoint：

| Path | 參數 |
|------|------|
| `GET /V3/Map/GTFS/Static` | **無任何參數** — 全國一整包 |
| `GET /V3/Map/GTFS/Static/Rail/{OperatorCode}` | `OperatorCode`：TRA / THSR / TRTC / KRTC / TYMC / KLRT / NTDLRT / TMRT / NTMC / TRTCMG / NTALRT / AFR（**只有軌道，沒有公車**）|

base URL 是 `https://tdx.transportdata.tw/api/gtfs`，一樣要 OAuth2 Bearer token。

這點我用兩次獨立查詢交叉確認過。意思是：T-Bus 想要「台北市的公車靜態資料」，在 GTFS 這條路上必須**下載全國一整包再自己切**。而現在的 REST 是 `City/{city}` 精準取用。對一個 mobile-first、只做 6 直轄市的 App 來說，這是明顯的退步。

### 發現 2：GTFS-RT 還沒完全上線

官方[資料更新與上架](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang/zi-liao-geng-xin-yu-shang-jia)頁面明寫：「動態資料的供應機制仍在處理中，尚未完全上線。」

靜態更新頻率是**每日一次**（台北捷運那份是不定期）。

### 發現 3：`parent_station` 大概率取代不了 `mergeStops.ts`

看了 `src/commuter/lib/mergeStops.ts`，你的分組鍵是：

```
key = stopNameZh | bearing | (address ?? coords@4dp)
```

其中 **`bearing`（往南／往北）在 GTFS 標準裡沒有對應欄位**。GTFS 的 `parent_station` 表達的是「站體 → 月台」的階層（設計給捷運/車站用），不是「馬路兩側同名招牌」。這兩件事語意不同。

所以就算 TDX 的 GTFS 有填 `parent_station`，也只能處理捷運場站，處理不了你真正在解的那個問題（同一根招牌多個 StopUID）。這段邏輯**留著**。

> 這一項還沒實測。腳本會量 `parent_station` 的實際填充率，跑完就有數字。

### 還沒量到的：檔案大小

全國 GTFS 到底多大、Worker 解得動解不動，需要實際下載才知道。**腳本已經寫好了**，見下。

---

## 給你跑的實測腳本

新增 `scripts/gtfs-spike.mjs`（唯讀，不碰任何現有檔案）。在專案根目錄執行：

```bash
node scripts/gtfs-spike.mjs
```

它會做四件事：

1. 從 `cloudflare-worker/.dev.vars` 讀 credentials，走 OAuth2 拿 token
   （**credentials 不會被印出來、不會寫進報告、不會離開你的機器**）
2. 下載 `/V3/Map/GTFS/Static`，量**實際大小**與**下載耗時**
3. 用純 Node 解壓（自己讀 ZIP central directory + `inflateRaw`，不依賴 tar / unzip / PowerShell），列出每個 `.txt` 的大小，量**解壓耗時**
4. 分析 `stops.txt`：
   - 總站數、欄位清單
   - **`parent_station` 填充率** → 決定發現 3 的結論
   - **`stop_id` 是否對得上 REST 的 `StopUID`／`StopID`** → 決定使用者 favorite（localStorage 存的是 `stopId`）會不會全部失效

結果寫到 `spike-out/GTFS_SPIKE_RESULT.md`，貼回來給我判讀。

> 腳本我在 mock TDX server 上跑過完整 end-to-end（OAuth → 下載 zip → 解壓含巢狀目錄 → CSV 解析含引號內逗號 → 填充率 → ID 比對 → 判定分支），四個階段都通。
> 建議把 `spike-out/` 加進 `.gitignore`。

---

## QODA（修正版）

### Question

在「前提有誤 + GTFS 沒有分縣市 endpoint」之後，下一步該做什麼？

### Options

**★ Option B′（推薦）：先修快取持久化，GTFS 暫緩**
把 `wrangler.toml` 裡註解掉的 KV binding 啟用，`tdxFetchCached` 加一層 KV（memory → KV → TDX 三層），資料格式完全不動。

- ✅ **直接命中真正的瓶頸**，冷 isolate 不再重抓整城市
- ✅ 改動範圍極小：`wrangler.toml` 解註解 + `types.ts` 一行 + `tdx-client.ts` 一個函式，**不碰 `tdx-endpoints.ts` 與前端任何一行**
- ✅ 這條路你自己在註解裡就規劃好了（「v2 啟用」），等於把既定計畫做完
- ✅ 完全沒有 TDX GTFS Beta 收費的風險曝險
- ❌ 資料層仍綁 TDX 專有 schema（但這件事現在不痛）

**Option B″：仍走 GTFS，但改成 build-time ingest**
不在 Worker 裡解 GTFS，改成 CI 定期跑腳本把全國 GTFS 切成各縣市 JSON 丟 R2，Worker 只讀 R2。

- ✅ 資料層標準化的長期好處還在
- ❌ 新增 CI pipeline + R2 依賴，複雜度跳一級
- ❌ 為了「未來可能國際化」付現在的成本，而 T-Bus 明確只做台灣
- ❌ favorite 的 `stopId` 可能全部失效（等腳本結果才知道）
- ❌ TDX GTFS Beta 收費時程未定

**Option C：兩件事都先不做，跑完腳本再說**

- ✅ 資訊最完整才決策
- ❌ KV 這件事跟腳本結果無關，沒必要一起等

### Decision（我的推薦）

**推薦 Option B′，而且建議跟腳本結果脫鉤、可以直接開始。**

理由：GTFS 對 T-Bus 的價值幾乎全部來自「跨國多城市」，而 TDX 連分縣市的公車 GTFS 都沒有，這個價值在台灣情境下根本兌現不了。反過來，KV 持久化是你自己已經寫在註解裡的計畫，改動不到 30 行，命中的是真正在燒額度的問題。

先把便宜又有效的做掉，GTFS 等腳本數字出來再談，而且大概率結論是「現在不做」。

### Approval

**Option B′ 我還沒動手，等你 sign-off。**

如果你同意，我會做的具體改動：

1. `wrangler.toml` — 解註解 `[[kv_namespaces]]`（id 需要你先跑 `wrangler kv namespace create CACHE` 給我）
2. `types.ts` — 解註解 `CACHE?: KVNamespace`
3. `tdx-client.ts` — `tdxFetchCached` 改三層：memory → KV → TDX；只有 `ttlSec >= 3600` 的靜態資料寫 KV，15s 的 ETA 不寫（KV 最小 TTL 是 60s，且寫入有成本）
4. 不碰 `tdx-endpoints.ts`、不碰前端

另外兩件小事，要不要一起做你決定：
- `index.ts` 加 `scheduled` handler + cron，每天預熱 6 直轄市的 KV（讓使用者永遠不吃冷啟動）
- `spike-out/` 加進 `.gitignore`

---

## 資料來源

- [TDX GTFS 服務 OpenAPI spec](https://tdx.transportdata.tw/webapi/File/Swagger/V3/7eeb6468-9935-4f12-be82-b2224bda3879)
- [TDX GTFS — 下載方式](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang/xia-zai-fang-shi)
- [TDX GTFS — 資料更新與上架](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang/zi-liao-geng-xin-yu-shang-jia)
- 專案內：`cloudflare-worker/src/tdx-client.ts`、`cloudflare-worker/src/tdx-endpoints.ts`、`cloudflare-worker/src/types.ts`、`cloudflare-worker/src/index.ts`、`cloudflare-worker/wrangler.toml`、`src/commuter/lib/mergeStops.ts`

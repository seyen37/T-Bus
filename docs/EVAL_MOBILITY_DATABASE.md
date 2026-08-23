# Mobility Database 對 T-Bus 的可行性評估

> 評估日期：2026-08-20
> 評估對象：[Mobility Database](https://mobilitydatabase.org/)（MobilityData 維護的全球 GTFS / GTFS-RT / GBFS 目錄）
> 評估重點：**台灣資料涵蓋度**
> 狀態：**評估階段，未動任何 code**

---

## TL;DR

**不建議把 Mobility Database 當作 T-Bus 的資料源。**

理由很單純：MDB 上台灣的 feed 全部是 2021 年的死資料，來自已停運的 TransitFeeds S3 快照，service date range 停在 2021-12-31，且完全沒有台灣的 GTFS Realtime 或 GBFS。對一個主打「即時 ETA」的通勤 App 來說，這批資料的價值是零。

**但這次調查挖到一個真正有用的東西：TDX 自己就提供 GTFS + GTFS Realtime 服務（Beta，目前免費下載）。**
這條路可以直接解掉 T-Bus 目前最大的架構痛點，也就是個人會員 50 req/hour 的額度被靜態資料吃掉。詳見下方「意外收穫」與 QODA。

---

## 一、Mobility Database 是什麼

| 項目 | 內容 |
|------|------|
| 維護者 | MobilityData（非營利，同時也是 GTFS / GBFS 規格的維護單位） |
| 規模 | 6,000+ feeds，99+ 國家 |
| 涵蓋格式 | GTFS Schedule、GTFS Realtime、GBFS |
| 費用 | 免費（瀏覽與下載）；使用 API 需註冊帳號拿 token。FAQ 稱平台支援商業用途，但實際授權以**各 feed 原始提供者的條款**為準，MDB 只是目錄與鏡像，詳見其 [terms-and-conditions](https://mobilitydatabase.org/terms-and-conditions) |
| 更新機制 | 每天 UTC 午夜檢查登記的 feed URL，內容有變就自動建立新的 Feed Version |
| 加值功能 | 歷史版本保存、資料鏡像、穩定 URL、內建三套官方 validator（Canonical GTFS Schedule Validator / GTFS-RT Validator / GBFS Validator）產出品質報告 |
| API 文件 | https://mobilitydata.github.io/mobility-feed-api/SwaggerUI/index.html |

平台本身做得很紮實，問題不在平台，在台灣的資料。

---

## 二、台灣涵蓋度實測（本次評估核心）

### 2.1 已查證的台灣 GTFS Schedule feed

| mdb ID | 名稱 | 來源 URL | 資料新鮮度 |
|--------|------|----------|-----------|
| mdb-1277 | Taichung GTFS Schedule Feed | `openmobilitydata-data.s3.../feeds/taiwan/955/**20210317**/gtfs.zip` | service range **2021-01-01 ~ 2021-12-31**，88 條路線，2 errors / 12 warnings |
| mdb-1276 | Miaoli GTFS Schedule Feed | `.../feeds/taiwan/954/**20210315**/gtfs.zip` | 同為 2021 快照，1 error / 6 warnings |
| mdb-998 | 彰化／員林線 | `gtfs.taichung.gov.tw/bnb/api/gtfs/yl/...` | 2021 |
| mdb-1073 | 員林客運（公總） | 同上 `/yl` | 2021 |
| mdb-1074 | NT_全航客運（公總）+2 | `gtfs.taichung.gov.tw/bnb/api/gtfs/nt/latest` | 最新資料集 **2021-03-16**，無驗證報告 |
| mdb-1083 | 豐原客運 | 同上 `/tc` | 2021 |

台灣的 feed 大致分兩群，一群是台中市政府代管的「公總」各客運業者 feed（一家客運一個 feed，路徑代碼 yl / ch / nt / tc / ml），另一群是 TransitFeeds 時代留下的縣市級快照。**兩群都停在 2021 年。**

> 精確總數未能列舉完（GitHub API 在此環境回 403、systems.csv 與目錄列表被截斷）。保守推估約 10~40 個，以公總各業者為主體。這個數字是推估，不是查證結果。

### 2.2 GTFS Realtime

**查不到任何台灣的 GTFS-RT feed。** 屬於 negative evidence（多角度搜尋皆無命中），非 100% 排除，但可信度高。

### 2.3 GBFS（YouBike 等共享運具）

**查不到台灣的 GBFS 系統。** YouBike 走的是自家 JSON API、data.taipei / data.gov.tw 開放資料、以及 TDX，並沒有輸出 GBFS 標準格式。

> 這是本次證據最弱的一項：GBFS 官方 `systems.csv` 有 1537 行、214 KB，抓取被截斷，無法直接看到 Country Code = TW 的列。若要 100% 確認，可自行執行：
> ```bash
> curl -s https://raw.githubusercontent.com/MobilityData/gbfs/master/systems.csv | grep -i ',TW,'
> ```

### 2.4 其他值得知道的坑

- MDB 把台灣標成 **"Taiwan, Province of China"**（ISO 3166 官方名稱），用 "Taiwan" 在網站上搜尋常常搜不到；catalog 檔名前綴是 `tw-`，`country_code` 欄位是 `"TW"`。
- **地理標註品質差**：mdb-1074 的 catalog 檔名寫 changhua、網站頁面顯示 Nantou、feed 名稱前綴是 `NT_`。如果未來真的要程式化篩選台灣資料，不能只信 `subdivision_name`。
- **Transitland（競品目錄）反而有收 TDX**（`f-bus~taipei~tdx~tw`、`tdx.transportdata.tw.dmfr.json`），MDB 目前沒有。若真的想從第三方目錄拿台灣資料，Transitland 比 MDB 新。

---

## 三、意外收穫：TDX 自己就有 GTFS 服務

這是本次評估最有價值的發現。

**TDX GTFS 服務（Beta）** — [官方說明](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang)

| 項目 | 內容 |
|------|------|
| 靜態涵蓋 | 市區公車、公路客運、台灣好行、高鐵、臺鐵、捷運（北捷／桃捷／高捷／中捷／新北）、輕軌、纜車、森林鐵路、本島渡輪、離島與小三通航線、國內航線 |
| 動態涵蓋 | GTFS Realtime：**公車、臺鐵、高鐵、部分捷運**（車輛位置、行程更新） |
| 場站 pathways | 高鐵、臺鐵、北捷 121 站、桃捷、高捷的場站設施連通資訊 |
| 費用 | **測試階段免費下載**；官方明說「後續收費規範研議中」 |

### 為什麼這對 T-Bus 是重點

T-Bus 目前的架構痛點寫在 README 裡：TDX 個人會員 **50 req/hour**，Worker 端要靠 15s ETA cache + 24h 靜態 cache 激進節流。

但站牌、路線、時刻表這些**本來就是靜態資料**，用 REST API 一筆一筆撈是最貴的做法。改成「一天下載一次 GTFS zip，解析後存進 Cloudflare R2 / KV」之後：

- 附近站牌查詢、站名搜尋、路線清單 → **完全不打 TDX API**，直接查自己的 KV
- 50 req/hour 的額度 **全部留給即時 ETA**，等於實質額度大幅放寬
- `/commuter-api/nearby` 的延遲下降（不用等 TDX 回應）
- 6 直轄市涵蓋（Q3 2026 目標）從「多打幾支 API」變成「多解析幾個縣市的 zip」

這不是為了追時髦換格式，是直接解掉現有的 rate limit 瓶頸。

### 風險要先講清楚

1. **Beta 會收費**：官方已明示後續收費規範研議中，這是不確定性最大的一點。不過 T-Bus 本來就在 roadmap 排了「TDX 商用會員評估」，這件事早晚要面對。
2. **Cloudflare Worker 解 zip 的成本**：Worker 有 CPU time 與記憶體限制，GTFS zip 解析比較適合放 Cron Trigger 或 Workers Queue 做離線 ingest，不能放在 request path 上。
3. **同物理位置合併邏輯要重寫**：README 提到 T-Bus 目前自己處理「同一根招牌多個 StopUID」的合併。GTFS 有 `parent_station` / `location_type` 機制，語意不完全等價，這段邏輯要重新驗證。
4. **即時 ETA 不建議換**：TDX 的 `EstimatedTimeOfArrival` REST API 直接給到站秒數，比自己從 GTFS-RT 的 TripUpdate 推算簡單得多，也更準。**ETA 這條路徑建議維持現狀。**

---

## 四、QODA

### Question

T-Bus 是否要導入 Mobility Database 作為資料源？若否，這次調查發現的 GTFS 路線是否值得走？

已知條件：
- T-Bus 現況 = TDX REST API + Cloudflare Worker proxy + 15s/24h cache，個人會員 50 req/hour
- 目標市場 = 台灣 6 直轄市（Q3 2026），中期加客運 / 公共自行車圖層（Q4 2026 - Q1 2027）
- MDB 台灣資料 = 2021 年死檔，無 RT、無 GBFS
- TDX 自身提供 GTFS + GTFS-RT，Beta 免費

未知：
- TDX GTFS 服務的實際更新頻率（官方文件未寫明）
- TDX GTFS Beta 何時開始收費、收多少
- TDX GTFS 的站牌 ID 與現行 REST API 的 `StopUID` 是否可對應

### Options

**Option A：維持現狀，MDB 純收藏**
把 MDB 記進 docs 當未來國際化的參考素材，程式面零改動。

- ✅ 零成本、零風險
- ❌ 50 req/hour 瓶頸沒解，6 直轄市涵蓋會越來越吃緊
- ❌ 資料層繼續綁死 TDX 專有 schema

**★ Option B（推薦）：MDB 不採用，但把靜態資料層改吃 TDX GTFS**
分兩階段：先做一個 spike 驗證 TDX GTFS 的資料品質與 ID 對應關係，驗證過再實作離線 ingest（Worker Cron → 解析 GTFS zip → 寫入 R2/KV）。ETA 維持走現有 REST API。

- ✅ 直接解掉 rate limit 瓶頸，這是現在最痛的地方
- ✅ 資料層標準化，未來換源（甚至換國家）成本大幅降低
- ✅ 只動靜態路徑，ETA 這條使用者最有感的路徑不動，風險可控
- ❌ Worker 要新增 ingest pipeline 與 R2/KV 依賴，架構複雜度上升
- ❌ 站牌合併邏輯要重寫並重新驗證
- ❌ TDX GTFS Beta 未來收費是懸而未決的風險

**Option C：採用 MDB 當資料源**
- ❌ 直接否決。2021 年的死資料無法支撐即時通勤 App。

**Option D：反向貢獻 —— 把 TDX feed 登記進 MDB**
- ✅ 社群貢獻、專案曝光、對開源 roadmap（2027 Phase 3）有加分
- ❌ 對產品功能零幫助，且需要確認 TDX 的授權條款允許第三方鏡像
- 💡 適合當作低優先度的 side quest，不該擋住主線

### Decision（我的推薦）

**推薦 Option B，而且建議先只做 spike，不要一次做完。**

MDB 這個資源本身很好，但它解決的是「跨國多城市」的問題，而 T-Bus 現在的問題是「台灣單國、rate limit 不夠用」，兩者不對盤。真正對盤的是 TDX 自己的 GTFS 服務 —— 它同時解掉 rate limit 和資料層耦合兩件事，而且不用換資料提供者，授權與資料品質的風險最低。

之所以強調先做 spike，是因為現在有三個 unknown 會直接決定這件事划不划算（更新頻率、ID 對應、收費時程）。花半天下載一份 TDX GTFS zip 打開看，比先寫 ingest pipeline 再發現 ID 對不起來便宜太多。

### Approval

**以上為評估，尚未動任何 code。請你 sign-off 後我再進行下一步。**

若你同意 Option B，我建議的第一步（spike）具體是：

1. 用你現有的 TDX credentials 下載一份公車 GTFS zip（先挑一個縣市，例如台北市）
2. 檢查 `stops.txt` 的 `stop_id` 是否可對應現行 REST API 的 `StopUID`
3. 檢查 `parent_station` 是否能取代 T-Bus 目前的「同物理位置合併」邏輯
4. 記錄檔案大小與解析耗時，評估 Worker / R2 的可行性
5. 產出一份 spike 結論，再決定要不要寫 ADR 進 `docs/`

這個 spike 不改動任何現有 code，只新增一支一次性的分析 script。

---

## 資料來源

- [MobilityDatabase 官網](https://mobilitydatabase.org/)
- [MobilityDatabase FAQ](https://mobilitydatabase.org/faq)
- [Taichung GTFS Schedule Feed (mdb-1277)](https://mobilitydatabase.org/feeds/gtfs/mdb-1277)
- [Miaoli GTFS Schedule Feed (mdb-1276)](https://mobilitydatabase.org/feeds/gtfs/mdb-1276)
- [NT_全航客運（公總）GTFS Schedule Feed (mdb-1074)](https://mobilitydatabase.org/feeds/gtfs/mdb-1074)
- [MobilityData/mobility-database-catalogs (GitHub)](https://github.com/MobilityData/mobility-database-catalogs)
- [MobilityData/gbfs systems.csv](https://github.com/MobilityData/gbfs/blob/master/systems.csv)
- [TDX GTFS 服務 Beta — 資料範圍](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang/zi-liao-fan-wei)
- [TDX GTFS 服務 Beta — 注意事項](https://motc-ptx.gitbook.io/tdx-zi-liao-shi-yong-kui-hua-bao-dian/data_notice/gtfs-fu-wu-beta-shi-yong-zhu-yi-shi-xiang/zhu-yi-shi-xiang)
- [原文：全球交通 Open Data 資料來源介紹](https://tools.wingzero.tw/articles/4026)
- [Transitland — TDX 台北公車 feed](https://www.transit.land/feeds/f-bus~taipei~tdx~tw)

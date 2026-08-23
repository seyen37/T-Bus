# TDX GTFS Spike 實測結果與判讀

> 執行日期：2026-08-20
> 腳本：`scripts/gtfs-spike.mjs`
> 端點：`GET https://tdx.transportdata.tw/api/gtfs/V3/Map/GTFS/Static`（全國一整包，無參數）

---

## 一、原始數據

| 項目 | 數值 |
|------|------|
| 下載大小 | **436.8 MB**（zip） |
| 下載耗時 | 32.0 s |
| 成員檔數 | 20 |
| 解壓後合計 | **7,338 MB**（膨脹 16.8 倍） |
| 全台站點數 | **162,445** |

### 檔案清單

| 檔案 | 壓縮後 | 解壓後 | T-Bus 需要 |
|------|-------:|-------:|:---:|
| `fare_leg_rules.txt` | 158.58 MB | 3,564.80 MB | ❌ |
| `fare_products.txt` | 132.75 MB | 2,708.13 MB | ❌ |
| `stop_times.txt` | 28.97 MB | 370.92 MB | 選配（時刻表） |
| `fare_rules.txt` | 32.23 MB | 237.33 MB | ❌ |
| `shapes.txt` | 54.60 MB | 201.77 MB | ❌（路線幾何） |
| `fare_attributes.txt` | 20.33 MB | 196.12 MB | ❌ |
| `trips.txt` | 2.06 MB | 20.81 MB | ✅ |
| `calendar.txt` | 1.09 MB | 10.01 MB | ✅ |
| **`stops.txt`** | **3.03 MB** | **9.70 MB** | ✅ |
| `translations.txt` | 1.53 MB | 8.57 MB | 選配（英文名） |
| `stop_areas.txt` | 0.67 MB | 3.65 MB | 選配 |
| `areas.txt` | 0.36 MB | 2.69 MB | 選配 |
| `calendar_dates.txt` | 0.29 MB | 2.02 MB | ✅ |
| `routes.txt` | 0.10 MB | 0.47 MB | ✅ |
| `frequencies.txt` | 0.04 MB | 0.44 MB | 選配（班距） |
| `pathways.txt` | 0.09 MB | 0.32 MB | 選配 |
| `levels.txt` | 0.05 MB | 0.22 MB | ❌ |
| `agency.txt` | 0.01 MB | 0.03 MB | ✅ |
| `rider_categories.txt` | ~0 | ~0 | ❌ |
| `fare_media.txt` | ~0 | ~0 | ❌ |

**票價相關四個檔案合計 6,706 MB，佔全部的 91%。** 加上 `shapes.txt` 共 6,908 MB（94%）都是 T-Bus 用不到的。

---

## 二、三個 unknown 的答案

### Q1：全國 zip 多大，Worker 吃得下嗎？

**吃不下，而且差三個數量級。** Cloudflare Worker 記憶體上限 128 MB，光下載就 436.8 MB。Worker 內 ingest 完全出局，這點沒有討論空間。

但**需要的部分很小**：`stops.txt` 9.70 MB + `routes.txt` 0.47 MB + `trips.txt` 20.81 MB ≈ 31 MB。

對照現況：REST 的台北市站點約 4 MB JSON，`StopOfRoute` 更是 **12.2 MB**（實測 KV 值大小）。
**全台 162,445 站的 GTFS `stops.txt` 只有 9.7 MB，比北北桃三市的 REST JSON（約 11.5 MB）還小。**

### Q2：`stop_id` 對得上 `StopUID` 嗎？

**100% 對得上（200/200）。**

```
GTFS stop_id 直接命中 StopUID: 200/200 (100.0%)
GTFS stop_id 直接命中 StopID:    0/200 (0.0%)
```

這是之前最大的遷移風險，現在解除了。使用者存在 localStorage 的 favorite `stopId` 可以無痛沿用，兩套資料也能互相對照。

`stop_id` 格式分布（數字→`#`、連續大寫→`A`）：

```
A#      × 149,791   ← TPE12345 這類，佔 92%
#       ×   7,326
A#-#    ×   4,684
A_#     ×     278   ← AirLine_CMJ 這類（航空/軌道）
其餘 4 種各 < 120
```

### Q3：`parent_station` 能取代 `mergeStops.ts` 嗎？

**不能。填充率只有 4.4%**（7,078 / 162,445）。

跟事前判斷一致：`parent_station` 表達的是「站體→月台」階層（設計給捷運車站），不是「馬路兩側同名招牌」。而且 `mergeStops.ts` 的分組鍵用了 `bearing`（往南／往北），GTFS 標準裡根本沒有對應欄位。

**結論：`mergeStops.ts` 留著，不動。**

---

## 三、判讀

### 我先前的判斷錯在哪

看到「436.8 MB / 單檔 2.84 GB」時我說「已經讓 B″ 完全出局」。那個判斷太快了 —— 它對「Worker 內 ingest」成立，但對「CI 離線 ingest」不成立。**94% 的體積是 T-Bus 根本不碰的票價與幾何資料**，需要的部分反而比現行 REST 更精簡。

### B″ 現在真正的價值主張

1. **全國涵蓋，而且更省**。現在 cron 只熱 6 直轄市，`citiesNear()` 會回的新竹、苗栗、彰化、南投等縣市全部吃冷啟動。要用 REST 補齊 22 縣市需要 66 個 request、幾十 MB JSON；GTFS 一個 9.7 MB 的檔案就全有了。
2. **KV 佔用會變小**。現在光台北 `StopOfRoute` 就 12.2 MB。從 `trips.txt` + `stop_times.txt` 在 CI 端建「站→路線」的精簡索引，體積可以小一個數量級。
3. **`trip_headsign` 是原生的車頭牌**。我們上一輪為了終點站名，繞了 `/v2/Bus/Route` 的 Departure/Destination 加站序最後一站的 fallback。GTFS 直接有這個欄位，而且是 per-trip 的。
4. **時刻表**。`stop_times.txt` + `calendar.txt` + `frequencies.txt` 有首末班與班距，對應 roadmap 的假日班次提示。REST 要另外打好幾支。
5. **不用再踩 REST schema 的雷**。上一輪修的 destination 空、city 空、路線重複，全都是 REST 專有 schema 的坑。

### 成本與風險

1. **要新增一條 CI pipeline**。GitHub Actions 每日下載 436.8 MB、串流處理 371 MB 的 `stop_times.txt`、產出索引推 R2/KV。這是獨立的工程，不是改幾個檔案。
2. **ETA 一定得繼續走 REST**。TDX 官方明說 GTFS-RT 動態資料供應機制尚未完全上線。所以做完是**兩條 pipeline 並存**，不是取代。
3. **TDX GTFS 目前是 Beta 免費，官方明示「後續收費規範研議中」**。
4. **`stop_times.txt` 371 MB 不能整個讀進記憶體**，CI 端要串流處理。
5. KV 單筆 25 MB 上限仍在，索引要分縣市切。

### 一個沒驗證的可能性

ZIP 的中央目錄在檔尾，理論上可以用 **HTTP Range request** 只抓 `stops.txt` 那一段，避開 436.8 MB 的下載。前提是 TDX 的端點支援 `Range` header —— **未驗證**。如果支援，ingest 成本會從「436.8 MB」降到「3 MB」，整件事的性價比會完全改觀。

---

## 四、待決策

見對話中的 QODA。核心問題是：T-Bus 的 roadmap 短期目標是「完成 6 直轄市涵蓋」，而那個目標**現行 REST + KV 已經達成**。B″ 的價值主要兌現在「全國擴張」與「時刻表功能」，兩者都是 Q4 2026 以後的事。

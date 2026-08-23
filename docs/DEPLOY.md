# T-Bus Worker 部署 runbook

> 對象：`cloudflare-worker/`（commuter-api）
> 前端不在這次範圍，繼續跑本機 `localhost:3721`
> 建立日期：2026-08-20

---

## 0. 部署前要知道的三件事

**1. 部署後 Worker 是公開可存取的。**
`https://commuter-api.<你的subdomain>.workers.dev` 任何人都打得到。CORS 只擋瀏覽器，擋不住 curl。而 TDX 個人會員是 **50 req/hour**，被人亂打會把額度吃光。

目前沒有任何 rate limiting。個人 side project 階段可接受，但要知道這個曝險存在。真的要收斂，最省事的是在 Cloudflare Dashboard 對這個 Worker 加一條 WAF rate limiting rule。

**2. 線上 KV 是空的。**
`preview_id`（本機）和 `id`（線上）是兩個不同的 namespace。線上那個 `dcf0b243...` 目前沒有任何資料，所以部署後第一個請求會很慢（要現抓三個城市）。cron 跑過一次之後就會熱起來。

**3. cron 一天跑兩次，每次 18 個 TDX request。**
`0 4,16 * * *` UTC = 台北 12:00 / 24:00。加上真實流量，離 50/hr 還很寬鬆。

---

## 1. 起飛前檢查

```powershell
cd C:\Users\USER\Documents\Cowork\T-Bus\cloudflare-worker
npx tsc --noEmit          # 應該無輸出
npm test                  # 應該 32/32
```

兩個都綠才往下走。

---

## 2. 設定線上 secrets

`.dev.vars` **只在本機有效**，線上必須另外設。沒設的話 Worker 會退回 mock 模式，cron 也會直接印「無 TDX 憑證，略過預熱」然後什麼都不做。

**不要用手貼。** 2026-08-20 首次部署時就是手貼把 36 字元的 SECRET 貼進了 26 字元的
CLIENT_ID 欄位，線上一直回 `invalid_client`，查了好幾輪。直接從 `.dev.vars` 讀：

```powershell
$vars = @{}
Get-Content .dev.vars | ForEach-Object {
  if ($_ -match '^\s*([A-Z_]+)\s*=\s*(.+?)\s*$') { $vars[$Matches[1]] = $Matches[2] }
}
# 確認長度合理（ID 約 26 字元、SECRET 是 36 字元 UUID），不顯示內容
$vars.GetEnumerator() | ForEach-Object { "{0,-20} 長度={1}" -f $_.Key, $_.Value.Length }

# 用 secret bulk 從 JSON 檔上傳，不經過 stdin，值不會被多加字元
$j = @{ TDX_CLIENT_ID = $vars['TDX_CLIENT_ID']; TDX_CLIENT_SECRET = $vars['TDX_CLIENT_SECRET'] } | ConvertTo-Json
[IO.File]::WriteAllText("$PWD\secrets.tmp.json", $j)
npx wrangler secret bulk secrets.tmp.json
Remove-Item secrets.tmp.json
```

確認有設進去（只會列出名稱，不會顯示值）：

```powershell
npx wrangler secret list
```

應該看到 `TDX_CLIENT_ID` 與 `TDX_CLIENT_SECRET` 兩筆。

---

## 3. 部署

```powershell
npx wrangler deploy
```

留意輸出裡這幾行：

- `Uploaded commuter-api` 加版本號
- `Published commuter-api` 加網址 → **把這個網址記下來**
- `schedule: 0 4,16 * * *` → cron 有註冊成功
- KV binding `CACHE` 對應 `dcf0b24363d843839a7bd4a8d8beec56`（注意是 `id` 不是 `preview_id`）

### 如果 compatibility_date 報錯

wrangler 3.114 內建的 runtime 停在 2025-07-18，有可能對 `2026-01-01` 有意見。若 deploy 被擋，暫時把 `wrangler.toml` 改成：

```toml
compatibility_date = "2025-07-18"
```

deploy 成功後再處理 wrangler 升 v4 的事，不要在這一步卡住。

---

## 4. 驗證

把 `<URL>` 換成上一步記下的網址。

> ⏱ **deploy 後先等 20 秒再驗證。** 版本傳播需要幾秒，太快驗會打到舊版，
> 而結果看起來會像新程式有 bug。2026-08-21 就這樣白查了一輪。
> 懷疑是傳播還是真問題時：**等一下再跑同一條指令**，變了就是傳播。

### 4.1 健康檢查

```powershell
Invoke-RestMethod "<URL>/commuter-api/health"
```

```powershell
try { Invoke-RestMethod "<URL>/commuter-api/health" | ConvertTo-Json -Depth 3 }
catch { $_.ErrorDetails.Message }
```

**`try/catch` 是必要的** —— `/health` 不健康時回 503，`Invoke-RestMethod` 會把它當例外拋，
內容在 `$_.ErrorDetails.Message` 裡。看到紅字不代表壞掉，要讀內容。

四種可能的回應：

| `tdx.auth` | 狀態碼 | 意思 |
|---|---|---|
| （`configured: false`）| 200 | 沒設憑證，跑 mock 模式 |
| `ok` | 200 | 憑證真的驗證過了 |
| `failed` | 503 | **憑證真的錯**，回第 2 步 |
| `unverified` + `reason: rate_limited` | 503 | TDX 限流，**憑證沒被驗證，可能是好的**。等一分鐘重試 |

`rateLimit.known` 為 `false` 是正常的 —— 代表這個 isolate 還沒打過 TDX API。
先打一次 `nearby` 再打 `health` 就會看到實際餘額。

### 4.2 真實查詢

```powershell
$r = Invoke-RestMethod "<URL>/commuter-api/nearby?lat=25.05&lon=121.52"
$r.stops | Select-Object -First 5 stopId, city,
  @{n='路線';e={($_.routes | % routeNameZh) -join ','}},
  @{n='終點';e={($_.routes | % destination) -join ','}} | Format-Table -AutoSize
```

第一次會慢（線上 KV 還是空的）。要看的跟本機一樣：`city` 有值、`終點` 有值、路線沒有重複。

### 4.3 確認 KV 真的有寫進線上 namespace

⚠️ **這一步有兩個獨立的陷阱，兩個都踩過。**

**陷阱一：`--binding` 指到 preview namespace。**
`kv key list --binding CACHE` 列的是 preview（本機用的那個），而本機 `wrangler dev` 是
Miniflare 磁碟模擬、根本不往雲端寫，所以那個 namespace 永遠是空的。要用 `--namespace-id`。

**陷阱二（wrangler v4 起）：KV 指令預設查本機。**
v4 把 `kv` / `r2` 指令的預設從遠端改成本機，**一定要加 `--remote`**，否則查的是
`.wrangler/state/` 裡的模擬資料。這個改動讓陷阱一的假結論在 v4 之下用另一種方式重演，
而且連 `--namespace-id` 都救不了。

```powershell
# 線上：production id + --remote，兩個都不能少
npx wrangler kv key list --namespace-id dcf0b24363d843839a7bd4a8d8beec56 --remote
```

要數幾個 key（判斷 cron 有沒有在跑）用這段：

```powershell
$NS = "dcf0b24363d843839a7bd4a8d8beec56"
$keys = (npx wrangler kv key list --namespace-id $NS --remote | ConvertFrom-Json)
"總 key 數: $($keys.Count)   （17 縣市全熱 = 51）"
"涵蓋縣市: $(($keys.name -replace '.*City/([A-Za-z]+)\?.*','$1' | Sort-Object -Unique) -join ', ')"
```

⚠️ **`.Count` 一定要用括號包起來取，不要 `| Measure-Object | % Count`。**
PowerShell 5.1 的 `ConvertFrom-Json` 會把 JSON 陣列當成**單一物件**往下傳，不展開，
所以 `Measure-Object` 永遠回 1，不管裡面有幾筆。PowerShell 7 才會展開。
2026-08-21 就被這個騙過：實際有 51 個 key，指令回報 1，害我以為 KV 出問題。
**`1` 比 `0` 危險 —— 它看起來像「有東西只是不多」，不像明顯的壞掉。**

應該看到 5 個 key，`expiration` 是 24 小時後的 epoch 秒數：

```
tdx:v1:/v2/Bus/Route/City/Taipei?...
tdx:v1:/v2/Bus/Stop/City/NewTaipei?...
tdx:v1:/v2/Bus/Stop/City/Taipei?...
tdx:v1:/v2/Bus/Stop/City/Taoyuan?...
tdx:v1:/v2/Bus/StopOfRoute/City/Taipei?...
```

**這一步是整條鏈路的關鍵驗證** —— 本機的 KV 是 Miniflare 模擬的，這裡才是真的 Cloudflare KV。

### 4.4 確認第二次查詢變快

再打一次 4.2，應該明顯快很多（吃 KV 不打 TDX）。

---

## 5. 驗證 cron

cron 要等台北時間 12:00 或 24:00 才會自己跑。想確認它有沒有正常運作：

```powershell
npx wrangler tail
```

掛著等排程時間，應該會看到：

```
[cron] 預熱完成 6/6: Taipei, NewTaipei, Taoyuan, Taichung, Tainan, Kaohsiung
```

不想等的話，把 `wrangler.toml` 的 cron 暫時改成幾分鐘後的時間，deploy、看 tail、確認後改回 `0 4,16 * * *` 再 deploy 一次。

也可以直接看 Cloudflare Dashboard 的 Workers → commuter-api → Settings → Trigger Events，確認 Cron Triggers 列著 `0 4,16 * * *`。

---

## 6. 回滾

```powershell
npx wrangler deployments list     # 找到上一版的 deployment id
npx wrangler rollback <id>
```

這次改動沒有資料庫 migration，也沒有破壞性的 schema 變更，所以回滾是乾淨的。KV 裡的資料格式（封套 `{d, e}`）是這版新加的，回滾到舊版後舊 code 讀不懂那些 key，但**舊 code 根本不會去讀 KV**（binding 是新加的），所以不會出錯，只會退回原本的記憶體快取行為。

要連 KV 一起清掉的話：

```powershell
$NS = "dcf0b24363d843839a7bd4a8d8beec56"
npx wrangler kv key list --namespace-id $NS --remote | ConvertFrom-Json | % { npx wrangler kv key delete --namespace-id $NS --remote $_.name }
```

---

## 檢查清單

- [ ] `npx tsc --noEmit` 無輸出
- [ ] `npm test` 32/32
- [ ] 用 `wrangler secret bulk` 設好兩個 secret（不要手貼）
- [ ] `wrangler secret list` 看得到兩筆
- [ ] `wrangler deploy` 成功，記下網址
- [ ] deploy 輸出有 `schedule: 0 4,16 * * *`
- [ ] `/commuter-api/health` 回 `source: tdx`（注意這不代表憑證正確）
- [ ] `/commuter-api/nearby` 的 city / 終點有值、路線不重複
- [ ] `wrangler kv key list --namespace-id dcf0b243... --remote` 看得到 key（`--namespace-id` 與 `--remote` 兩個都不能少）
- [ ] 第二次查詢明顯變快
- [ ] cron 在排程時間有印出「預熱完成 6/6」

---

## 2026-08-20 首次部署結果

- URL：`https://commuter-api.baoclaw-seyen37.workers.dev`
- cron `0 4,16 * * *` 已註冊
- KV production namespace 已寫入 5 個 key，TTL 24h
- nearby / stop detail 皆回傳正確的 city、去重後的路線、車頭牌終點
- 第二次查詢 86ms（第一次冷啟動約 5.2 秒）

**踩到的兩個坑（都已寫進上面步驟）**：
1. 手貼 secret 貼錯欄位，線上回 `invalid_client`，而 `/health` 仍顯示 `source: tdx` 沒能反映出來
2. 用 `kv key list --binding CACHE` 驗證，列到的是 preview namespace（永遠空的），誤判成 KV 沒生效

**尚未驗證**：cron 實際觸發。部署完成時間晚於今日 16:00 UTC 那班，
下一班是隔日 04:00 UTC（台北 12:00）。

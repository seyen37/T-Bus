# Commuter API Worker

Cloudflare Worker：為通勤模式（Commuter Mode）提供 TDX 巴士資料代理。

## 目前狀態

**Mock 模式** — TDX 人工審核中，Worker 目前回傳雙北 10 站的假資料。
真 TDX 憑證接上後，前端契約完全不動，只要 set secret + 解開 `tdx-client.ts` 的 TODO。

## 本機開發

```bash
cd cloudflare-worker
npm install
npm run dev   # 跑在 http://localhost:8787
```

快速測：
```bash
curl "http://localhost:8787/commuter-api/health"
curl "http://localhost:8787/commuter-api/nearby?lat=25.04&lon=121.54&radius=5000"
curl "http://localhost:8787/commuter-api/search?q=忠孝"
curl "http://localhost:8787/commuter-api/eta?stop_id=TPE-100520"
curl "http://localhost:8787/commuter-api/stop/TPE-100520"
```

前端 Vite dev server（3721）會透過 `vite.config.ts` 的 proxy 把
`/commuter-api/*` 轉打到 `8787`，所以**開發時兩個 server 都要跑**。

`npm run dev:all`（於 mini-taiwan-pulse 根目錄）會一次起兩個。

## 部署

```bash
npx wrangler login
npm run deploy   # → https://commuter-api.<你的帳號>.workers.dev
```

部署後前端 prod build 需要改 `VITE_COMMUTER_API_BASE`（或用 Cloudflare Pages
同帳號走 `/commuter-api/*` 路由 binding，無需 CORS）。

## TDX 憑證 (拿到後)

```bash
npx wrangler secret put TDX_CLIENT_ID
npx wrangler secret put TDX_CLIENT_SECRET
```

secrets 只存在 Cloudflare edge，**絕不進 repo**。

## Endpoint 契約

所有回應皆為 JSON，含 `X-Data-Source: mock|tdx` header 方便前端辨識資料源。

| Path | Query | 回傳 |
|---|---|---|
| `GET /commuter-api/health` | — | `{ ok, source, mockStopsCount, timestamp }` |
| `GET /commuter-api/nearby` | `lat`,`lon`,`radius` (m) | `{ stops: BusStop[], query }` |
| `GET /commuter-api/search` | `q` | `{ stops: BusStop[] }` |
| `GET /commuter-api/eta` | `stop_id` | `{ stopId, fetchedAt, etas: StopETA[] }` |
| `GET /commuter-api/stop/:stopId` | — | `BusStopDetail` |

型別定義見 [`src/types.ts`](./src/types.ts)。

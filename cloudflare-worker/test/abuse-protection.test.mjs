/**
 * 濫用防護的兩層測試。
 *
 * 背景：Worker 是公開的，CORS 只擋瀏覽器擋不住 curl。被打時會燒掉三種預算，
 * 而它們的脆弱程度差很多：
 *   - TDX：**每分鐘 5 次** ← 最脆弱
 *   - Cloudflare 請求：10 萬/日
 *   - KV 讀取：10 萬/日
 *
 * 攻擊方式比想像中簡單：靜態資料都在 KV（不吃額度），但 **ETA 的 TTL 只有
 * 20 秒，而快取 key 是站牌清單**。把 lat/lon 稍微變一下就會產生不同的站牌
 * 組合、不同的 key、一次新的 TDX 呼叫。變十幾組座標就能把整分鐘的額度打光，
 * 而合法使用者會跟著一起 429。
 *
 * 所以防護分兩層，各管各的：
 *   1. IP 限流（Rate Limiting binding）→ 擋隨手濫用，保護 Cloudflare 與 KV 額度
 *   2. TDX 預算護欄（tdxFetchCachedStaleOk）→ 額度見底改回過期快取，把 TDX 損害封頂
 *
 * **第 1 層擋不住第 2 層要解的問題**（per-colo 計數器 + 單一 colo 內就能打光
 * TDX），這也是為什麼兩層都要有。
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

let tdxCalls = [];
/** 每次回應宣告的剩餘額度 */
let remaining = 5;

const STOP_TPE1 = {
  StopUID: "TPE1",
  StopID: "1",
  StopName: { Zh_tw: "中山市場", En: "Zhongshan Market" },
  StopPosition: { PositionLat: 25.05, PositionLon: 121.52 },
  StopAddress: "中山北路1段85號",
  Bearing: "N",
  LocationCityCode: "TPE",
};

const ETA_ROW = {
  StopUID: "TPE1",
  RouteUID: "TPE9",
  RouteName: { Zh_tw: "藍7" },
  Direction: 0,
  EstimateTime: 120,
  StopStatus: 0,
};

function installFakeFetch() {
  tdxCalls = [];
  remaining = 5;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    tdxCalls.push(u);
    const body = u.includes("/Bus/Stop/")
      ? [STOP_TPE1]
      : u.includes("/EstimatedTimeOfArrival/")
        ? [ETA_ROW]
        : [];
    return new Response(JSON.stringify(body), {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining-minute": String(remaining),
        "ratelimit-reset": "45",
      },
    });
  };
}

const baseEnv = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

/** 假的 Rate Limiting binding */
function makeLimiter(allowFirstN) {
  return {
    calls: [],
    async limit({ key }) {
      this.calls.push(key);
      return { success: this.calls.length <= allowFirstN };
    },
  };
}

async function fresh() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  const worker = (await import("../dist/index.js")).default;
  return { client, worker };
}

const req = (path, ip = "1.2.3.4") =>
  new Request(`https://example.com${path}`, { headers: { "CF-Connecting-IP": ip } });

describe("第 1 層：IP 限流", () => {
  beforeEach(installFakeFetch);

  test("★ 超過額度回 429，而且不進到任何 handler", async () => {
    const { worker } = await fresh();
    const limiter = makeLimiter(1);
    const env = { ...baseEnv(), RATE_LIMITER: limiter };

    const first = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env);
    assert.equal(first.status, 200, "第一個請求該通過");
    const callsAfterFirst = tdxCalls.length;

    const second = await worker.fetch(req("/commuter-api/nearby?lat=25.06&lon=121.53"), env);
    assert.equal(second.status, 429);
    assert.equal(
      tdxCalls.length,
      callsAfterFirst,
      "被擋下的請求不該產生任何 TDX 呼叫 —— 限流要發生在 handler 之前",
    );
  });

  test("429 要帶 Retry-After，讓客戶端知道等多久", async () => {
    const { worker } = await fresh();
    const env = { ...baseEnv(), RATE_LIMITER: makeLimiter(0) };

    const res = await worker.fetch(req("/commuter-api/health"), env);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "60");
  });

  test("用 IP 當 key", async () => {
    const { worker } = await fresh();
    const limiter = makeLimiter(99);
    const env = { ...baseEnv(), RATE_LIMITER: limiter };

    await worker.fetch(req("/commuter-api/health", "9.9.9.9"), env);
    assert.deepEqual(limiter.calls, ["9.9.9.9"]);
  });

  test("沒綁 binding 時直接放行（本機與測試不該被擋）", async () => {
    const { worker } = await fresh();
    const res = await worker.fetch(req("/commuter-api/health"), baseEnv());
    assert.equal(res.status, 200);
  });

  test("★ 限流器自己壞掉不能讓整個服務不可用", async () => {
    const { worker } = await fresh();
    const env = {
      ...baseEnv(),
      RATE_LIMITER: {
        async limit() {
          throw new Error("binding boom");
        },
      },
    };

    const res = await worker.fetch(req("/commuter-api/health"), env);
    assert.equal(res.status, 200, "限流器故障應該放行，不是全站 500");
  });
});

describe("第 2 層：TDX 預算護欄", () => {
  beforeEach(installFakeFetch);

  test("端到端：ETA 在快取有效期內重複查詢不會多打 TDX", async () => {
    // ⚠️ 這條**沒有**驗到 stale 路徑。TTL_ETA 是 20 秒的模組常數，測試裡沒辦法
    // 在合理時間內讓它過期。stale 路徑由下面那條 client 層的測試守著。
    // 這條守的是更基本的事：快取真的有在擋重複呼叫。
    const { worker } = await fresh();
    const env = baseEnv();
    remaining = 5;

    const first = await worker.fetch(req("/commuter-api/eta?stop_id=TPE1"), env);
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.stale, undefined, "新鮮資料不該有 stale 標記");
    assert.ok(tdxCalls.length > 0, "第一次應該真的打過 TDX");
    const after = tdxCalls.length;

    await worker.fetch(req("/commuter-api/eta?stop_id=TPE1"), env);
    assert.equal(tdxCalls.length, after, "快取有效期內不該再打");
  });

  test("★ 額度充足時照常刷新，不會誤用過期資料", async () => {
    const { worker } = await fresh();
    const env = baseEnv();
    remaining = 5;

    const res = await worker.fetch(req("/commuter-api/eta?stop_id=TPE1"), env);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.stale, undefined, "額度夠就不該回 stale");
    assert.ok(body.etas.length > 0);
  });

  test("stale 標記要帶原因與資料年齡，不能只說「舊的」", async () => {
    const { client } = await fresh();
    const env = baseEnv();

    // 直接測 client 層：先塞一筆短 TTL 的資料，等它過期，再把額度打到見底
    remaining = 5;
    await client.tdxFetchCachedStaleOk(env, "/v2/Bus/EstimatedTimeOfArrival/x", 0.02);
    await new Promise((r) => setTimeout(r, 40)); // 超過 20ms TTL

    remaining = 0;
    await client.tdxFetchCached(env, "/v2/Bus/Stop/City/Taipei?seed=2", 86400).catch(() => {});

    const callsBefore = tdxCalls.length;
    const r = await client.tdxFetchCachedStaleOk(env, "/v2/Bus/EstimatedTimeOfArrival/x", 0.02);

    assert.equal(r.stale, true, "應該回過期資料");
    assert.equal(typeof r.ageSec, "number", "要帶資料年齡");
    assert.equal(tdxCalls.length, callsBefore, "不該打 TDX");
  });

  test("★ 沒有可用的過期資料時仍會正常去打，不是靜默回空", async () => {
    const { client } = await fresh();
    const env = baseEnv();

    // 額度見底，但這個 path 從來沒被快取過
    remaining = 0;
    await client.tdxFetchCached(env, "/v2/Bus/Stop/City/Taipei?seed=3", 86400).catch(() => {});
    const callsBefore = tdxCalls.length;

    const r = await client.tdxFetchCachedStaleOk(env, "/v2/Bus/EstimatedTimeOfArrival/never", 20);

    assert.equal(r.stale, false);
    assert.ok(tdxCalls.length > callsBefore, "沒有舊資料可用時該照常去打，讓上層決定怎麼處理失敗");
  });
});

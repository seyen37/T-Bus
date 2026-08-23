/**
 * TDX 網路呼叫閘門測試。
 *
 * 背景：`searchStopsByName` 對 6 個城市、`searchNearbyStops` 對 3 個、
 * `decorateWithRoutesAndETAs` 對每個城市的路線索引與 ETA，全都用 `Promise.all`。
 * TDX 個人會員每分鐘只有 5 次，2026-08-20 線上 cron 就是因為併發而全面 429。
 *
 * 但併發本身不是錯 —— **KV 命中時併發是對的**，KV 讀不吃 TDX 額度，
 * 改成循序只會讓正常情況變慢（一個城市約 4 MB）。
 *
 * 所以閘門下在「真正打網路」那一層。這裡守的就是這個分界：
 *   1. KV miss 的網路呼叫要排隊（同時最多 1 個）
 *   2. KV 命中的路徑不受影響，維持併發
 *   3. 一個呼叫失敗不能把整條佇列卡死
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

let tdxCalls = [];
let inFlight = 0;
let maxInFlight = 0;
/** 每個 TDX request 的耗時 */
let tdxMs = 20;
/** 要讓哪些 path 直接失敗 */
let failPaths = [];

function installFakeFetch() {
  tdxCalls = [];
  inFlight = 0;
  maxInFlight = 0;
  tdxMs = 20;
  failPaths = [];

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }

    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    tdxCalls.push(u);
    await new Promise((r) => setTimeout(r, tdxMs));
    inFlight--;

    if (failPaths.some((p) => u.includes(p))) {
      return new Response("boom", { status: 500 });
    }
    return new Response(JSON.stringify([]), {
      headers: { "content-type": "application/json" },
    });
  };
}

/** 會延遲的假 KV，用來驗證 KV 讀有沒有被閘門拖慢 */
function makeKV({ delayMs = 20, seeded = [] } = {}) {
  const store = new Map();
  for (const key of seeded) {
    store.set(key, JSON.stringify({ d: [], e: Date.now() + 3600_000 }));
  }
  return {
    reads: 0,
    async get(key, type) {
      this.reads++;
      await new Promise((r) => setTimeout(r, delayMs));
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
    },
  };
}

const baseEnv = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

let kvKey;
async function fresh() {
  const client = await import("../dist/tdx-client.js");
  kvKey = client.kvKey;
  client.clearMemoryCache();
  client.invalidateTdxToken();
  return client;
}

const CITIES = ["Taipei", "NewTaipei", "Taoyuan", "Taichung", "Tainan", "Kaohsiung"];
const pathFor = (c) => `/v2/Bus/Stop/City/${c}?$top=9999&$format=JSON`;
// 用 client 自己的 kvKey，不要在測試裡重刻前綴 —— 版本一升，
// 手刻的 key 會變成「塞錯地方」，測試卻只會表現成 KV miss。
const kvKeyFor = (c) => kvKey(pathFor(c));
const TTL = 86400;

describe("KV miss 的網路呼叫要排隊", () => {
  beforeEach(installFakeFetch);

  test("★ 6 個城市同時 miss：同一時間最多只有 1 個 TDX request 在飛", async () => {
    const client = await fresh();
    const env = { ...baseEnv(), CACHE: makeKV({ delayMs: 1 }) };

    await Promise.all(CITIES.map((c) => client.tdxFetchCached(env, pathFor(c), TTL)));

    assert.equal(tdxCalls.length, 6, "六個城市都該打到 TDX");
    assert.equal(
      maxInFlight,
      1,
      `同時最多只能有 1 個 TDX request，實際 ${maxInFlight}。` +
        "併發是 2026-08-20 線上 cron 全面 429 的直接原因。",
    );
  });

  test("沒綁 KV 時一樣要排隊", async () => {
    const client = await fresh();
    const env = baseEnv(); // 沒有 CACHE

    await Promise.all(CITIES.map((c) => client.tdxFetchCached(env, pathFor(c), TTL)));

    assert.equal(maxInFlight, 1, `實際 ${maxInFlight}`);
  });

  test("★ 一個呼叫失敗不會把佇列卡死", async () => {
    const client = await fresh();
    const env = baseEnv();
    failPaths = ["City/Taipei"];

    const results = await Promise.allSettled(
      CITIES.map((c) => client.tdxFetchCached(env, pathFor(c), TTL)),
    );

    const rejected = results.filter((r) => r.status === "rejected");
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    assert.equal(rejected.length, 1, "只有 Taipei 該失敗");
    assert.equal(fulfilled.length, 5, "其餘五個都要正常完成，佇列不能被卡住");
    assert.equal(maxInFlight, 1);
  });
});

describe("KV 命中不受閘門影響", () => {
  beforeEach(installFakeFetch);

  test("★ 六個城市全部命中 KV：不打 TDX，而且是併發讀不是循序", async () => {
    const client = await fresh();
    const kv = makeKV({ delayMs: 30, seeded: CITIES.map(kvKeyFor) });
    const env = { ...baseEnv(), CACHE: kv };

    const t0 = Date.now();
    await Promise.all(CITIES.map((c) => client.tdxFetchCached(env, pathFor(c), TTL)));
    const elapsed = Date.now() - t0;

    assert.equal(tdxCalls.length, 0, "全部命中 KV，不該打任何 TDX request");
    assert.equal(kv.reads, 6, "六個 KV 讀都該發生");
    assert.ok(
      elapsed < 30 * 4,
      `KV 讀應該併發（約 30ms），不是循序（約 180ms）。實際 ${elapsed}ms —— ` +
        "閘門若誤攔 KV 路徑，正常情況會明顯變慢。",
    );
  });

  test("部分命中：只有 miss 的那些排隊，命中的不受影響", async () => {
    const client = await fresh();
    // 前三個已在 KV，後三個要打 TDX
    const kv = makeKV({ delayMs: 1, seeded: CITIES.slice(0, 3).map(kvKeyFor) });
    const env = { ...baseEnv(), CACHE: kv };

    await Promise.all(CITIES.map((c) => client.tdxFetchCached(env, pathFor(c), TTL)));

    assert.equal(tdxCalls.length, 3, "只有沒命中的三個該打 TDX");
    assert.equal(maxInFlight, 1, "那三個仍要排隊");
  });
});

/**
 * KV 三層快取行為測試（node --test）
 *
 * 重點在證明「冷 isolate 命中 KV，不打 TDX」—— 這是這次改動的全部目的。
 * 用 import() 的 query string 讓 Node 重新載入模組，模擬 isolate 被回收。
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

// ── 假的 TDX ──────────────────────────────────────────
let tdxCalls = [];
let tdxPayload = [
  {
    StopUID: "TPE1",
    StopID: "1",
    StopName: { Zh_tw: "站一", En: "Stop One" },
    StopPosition: { PositionLat: 25.05, PositionLon: 121.52 },
    LocationCity: "Taipei",
  },
];

function installFakeFetch() {
  tdxCalls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    tdxCalls.push(u);
    // StopOfRoute 的形狀跟 Stop 不同，回錯會讓 searchNearbyStops 炸掉
    const body = u.includes("/Bus/StopOfRoute/")
      ? [{ RouteUID: "TPE_R1", RouteName: { Zh_tw: "紅30" }, Direction: 0, Stops: [{ StopUID: "TPE1" }] }]
      : tdxPayload;
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  };
}

// ── 假的 KVNamespace（只實作我們用到的 get/put）──────────
function makeKV(opts = {}) {
  const store = new Map();
  return {
    store,
    puts: [],
    async get(key, type) {
      if (opts.throwOnGet) throw new Error("KV get boom");
      const raw = store.get(key);
      if (raw === undefined) return null;
      // 真的 KV 接受 string 或 ArrayBufferView，兩種都要能讀回來
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      return type === "json" ? JSON.parse(text) : text;
    },
    async put(key, value, options) {
      if (opts.throwOnPut) throw new Error("KV put boom");
      const bytes =
        typeof value === "string" ? new TextEncoder().encode(value).byteLength : value.byteLength;
      this.puts.push({ key, bytes, ttl: options?.expirationTtl });
      store.set(key, value);
    },
  };
}

const baseEnv = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

let coldCounter = 0;
/** 模擬「全新的 Cloudflare isolate」：重新載入模組，記憶體快取歸零 */
async function coldIsolate() {
  return await import(`../dist/tdx-client.js?cold=${coldCounter++}`);
}

const STATIC_PATH = "/v2/Bus/Stop/City/Taipei?$top=9999&$format=JSON";
const ETA_PATH = "/v2/Bus/EstimatedTimeOfArrival/City/Taipei?$filter=x&$top=500&$format=JSON";
const TTL_STATIC = 86400;
const TTL_ETA = 20; // 對齊 tdx-endpoints 的實際值

describe("KV 三層快取", () => {
  beforeEach(() => installFakeFetch());

  test("完全 miss：打一次 TDX，並把結果寫進 KV", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.deepEqual(out, tdxPayload);
    assert.equal(tdxCalls.length, 1, "應該打一次 TDX");
    assert.equal(kv.puts.length, 1, "應該寫一次 KV");
    assert.equal(kv.puts[0].ttl, TTL_STATIC, "KV TTL 要等於 ttlSec");
    // 只驗「有版本前綴」而不是驗某個版本號：格式一改就要升版，
    // 版本號寫死會讓每次正當的升版都伴隨一條假紅燈。
    assert.match(kv.puts[0].key, /^tdx:v\d+:/, "key 要有版本前綴");
  });

  test("同 isolate 第二次：走記憶體，完全不碰 KV 也不碰 TDX", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    const before = kv.puts.length;
    await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);

    assert.equal(tdxCalls.length, 1, "第二次不該再打 TDX");
    assert.equal(kv.puts.length, before, "第二次不該再寫 KV");
  });

  test("★ 冷 isolate 命中 KV：不打 TDX（這次改動的核心）", async () => {
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    // 第一個 isolate 把資料寫進 KV
    const first = await coldIsolate();
    await first.tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.equal(tdxCalls.length, 1);

    // isolate 被回收，換一個全新的 —— 記憶體快取是空的
    const second = await coldIsolate();
    const out = await second.tdxFetchCached(env, STATIC_PATH, TTL_STATIC);

    assert.deepEqual(out, tdxPayload);
    assert.equal(tdxCalls.length, 1, "冷 isolate 應該吃 KV，TDX 呼叫數要維持 1");
  });

  test("改動前的行為對照：沒綁 KV 時，冷 isolate 一定會重打 TDX", async () => {
    const env = baseEnv(); // 沒有 CACHE

    const first = await coldIsolate();
    await first.tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    const second = await coldIsolate();
    await second.tdxFetchCached(env, STATIC_PATH, TTL_STATIC);

    assert.equal(tdxCalls.length, 2, "沒有 KV 就是會重抓 —— 這正是原本在燒額度的行為");
  });

  test("ETA(短 TTL) 不進 KV：KV 完全沒有讀寫", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    let gets = 0;
    const origGet = kv.get.bind(kv);
    kv.get = async (...a) => { gets++; return origGet(...a); };
    const env = { ...baseEnv(), CACHE: kv };

    await tdxFetchCached(env, ETA_PATH, TTL_ETA);

    assert.equal(kv.puts.length, 0, "短 TTL 的資料不該寫 KV（KV 下限 60s）");
    assert.equal(gets, 0, "也不該讀 KV");
    assert.equal(tdxCalls.length, 1);
  });

  test("KV 讀取爆炸：降級成打 TDX，不能讓請求失敗", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const env = { ...baseEnv(), CACHE: makeKV({ throwOnGet: true }) };

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.deepEqual(out, tdxPayload, "仍要回傳正確資料");
    assert.equal(tdxCalls.length, 1);
  });

  test("KV 寫入爆炸：資料照樣回得去", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const env = { ...baseEnv(), CACHE: makeKV({ throwOnPut: true }) };

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.deepEqual(out, tdxPayload);
  });

  test("KV 裡的資料過期：當成 miss 重抓", async () => {
    const { tdxFetchCached, kvKey } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    // 手動塞一筆已過期的封套。
    // key 一定要用 client 自己的 kvKey：寫死前綴的話，升版後這筆會塞到
    // 沒人讀的地方，測試照樣綠燈，但驗到的是「KV 根本沒這筆」而不是「過期」。
    const key = kvKey(STATIC_PATH);
    kv.store.set(key, JSON.stringify({ d: [{ stale: true }], e: Date.now() - 1000 }));

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.deepEqual(out, tdxPayload, "不能回傳過期資料");
    assert.equal(tdxCalls.length, 1);
  });

  test("超大 value：略過 KV 寫入但資料照回", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };
    const saved = tdxPayload;
    tdxPayload = [{ blob: "x".repeat(21 * 1024 * 1024) }]; // > 20MB 上限

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.equal(out[0].blob.length, 21 * 1024 * 1024, "資料仍要完整回傳");
    assert.equal(kv.puts.length, 0, "超過上限就不該寫 KV");

    tdxPayload = saved;
  });

  test("中文 payload：大小要用 UTF-8 byte 量，不能用 String.length", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };
    const saved = tdxPayload;
    // 7M 個中文字：String.length = 7M（低於 20MB 門檻），UTF-8 卻是 21MB（超過）。
    // 用 length 判斷會誤放行，用 byteLength 才會正確擋下。
    tdxPayload = [{ name: "中".repeat(7 * 1024 * 1024) }];

    const out = await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.equal(out[0].name.length, 7 * 1024 * 1024, "資料仍要完整回傳");
    assert.equal(kv.puts.length, 0, "UTF-8 超過 20MB 就該擋下，即使 String.length 只有 7M");

    tdxPayload = saved;
  });

  test("寫進 KV 的是 byte buffer，讀回來仍能正確還原中文", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };
    const saved = tdxPayload;
    tdxPayload = [{ StopUID: "TPE1", StopName: { Zh_tw: "中山市場" } }];

    await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    const cold = await coldIsolate();
    const out = await cold.tdxFetchCached(env, STATIC_PATH, TTL_STATIC);

    assert.equal(out[0].StopName.Zh_tw, "中山市場", "中文不能在 encode/decode 途中壞掉");
    assert.equal(tdxCalls.length, 1, "應該是從 KV 讀回來的");

    tdxPayload = saved;
  });

  test("超長 path：KV key 被 hash 縮短，不超過 512 bytes 上限", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };
    const longPath =
      "/v2/Bus/StopOfRoute/City/Taipei?$filter=" + encodeURIComponent("x".repeat(600));

    await tdxFetchCached(env, longPath, TTL_STATIC);

    assert.equal(kv.puts.length, 1);
    const key = kv.puts[0].key;
    assert.ok(key.length < 512, `key 長度 ${key.length} 應小於 512`);
    assert.match(key, /^tdx:v\d+:h:/, "應該用 hash 形式");
  });

  test("tdxRefreshCached：即使 KV 有資料也強制重抓並覆寫（cron 預熱靠這個）", async () => {
    const { tdxFetchCached, tdxRefreshCached } = await coldIsolate();
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    await tdxFetchCached(env, STATIC_PATH, TTL_STATIC);
    assert.equal(tdxCalls.length, 1);

    await tdxRefreshCached(env, STATIC_PATH, TTL_STATIC);
    assert.equal(tdxCalls.length, 2, "預熱必須真的重抓，否則 KV 到期會出現空窗");
    assert.equal(kv.puts.length, 2, "並且要覆寫 KV 重設 TTL");
  });

  test("並行同 path：只打一次 TDX（inflight 去重沒被破壞）", async () => {
    const { tdxFetchCached } = await coldIsolate();
    const env = { ...baseEnv(), CACHE: makeKV() };

    const [a, b, c] = await Promise.all([
      tdxFetchCached(env, STATIC_PATH, TTL_STATIC),
      tdxFetchCached(env, STATIC_PATH, TTL_STATIC),
      tdxFetchCached(env, STATIC_PATH, TTL_STATIC),
    ]);

    assert.equal(tdxCalls.length, 1, "三個並行請求只該打一次 upstream");
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });
});

describe("cron 預熱", () => {
  beforeEach(() => installFakeFetch());

  test("warmCityStatic 每個城市打 3 個 request 並寫 3 筆 KV", async () => {
    const { warmCityStatic } = await import(`../dist/tdx-endpoints.js?cold=${coldCounter++}`);
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    const r = await warmCityStatic(env, "Taipei");

    assert.equal(r.ok, true);
    assert.equal(r.city, "Taipei");
    assert.equal(tdxCalls.length, 3, "站點 + StopOfRoute + Route 頭尾牌");
    assert.equal(kv.puts.length, 3);
  });

  test("預熱打的 URL 必須跟一般查詢完全一致，否則快取 key 對不上", async () => {
    const mod = await import(`../dist/tdx-endpoints.js?cold=${coldCounter++}`);
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    // 注意：searchNearbyStops 在雙北座標會查 citiesNear() 回的 3 個城市，
    // 所以要 3 個都預熱過，命中率才是 100%。
    for (const c of ["Taipei", "NewTaipei", "Taoyuan"]) {
      await mod.warmCityStatic(env, c);
    }
    const warmedKeys = new Set(kv.store.keys());
    const tdxCallsAfterWarm = tdxCalls.length;

    // 換一個冷 isolate 走一般查詢路徑，應該全部命中 KV
    const cold = await import(`../dist/tdx-endpoints.js?cold=${coldCounter++}`);
    await cold.searchNearbyStops(env, 25.05, 121.52, 500);

    const nonEtaCalls = tdxCalls
      .slice(tdxCallsAfterWarm)
      .filter((u) => !u.includes("EstimatedTimeOfArrival"));

    assert.equal(
      nonEtaCalls.length,
      0,
      `預熱後的靜態查詢不該再打 TDX，但打了：${nonEtaCalls.join(", ")}`,
    );
    assert.ok(warmedKeys.size >= 2);
  });

  test("城市失敗時回傳 ok:false 而不是丟例外（一個城市掛掉不能拖垮整個 cron）", async () => {
    const { warmCityStatic } = await import(`../dist/tdx-endpoints.js?cold=${coldCounter++}`);
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 86400 }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("upstream down", { status: 503 });
    };

    const r = await warmCityStatic({ ...baseEnv(), CACHE: makeKV() }, "Taipei");
    assert.equal(r.ok, false);
    assert.match(r.error, /503/);
  });
});

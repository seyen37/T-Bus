/**
 * 城市站牌：分頁 + 精簡格式。
 *
 * 起因（2026-08-21）：`/v2/Bus/Stop/City/Taipei?$top=9999` 剛好回 9,999 筆，
 * 用 `$skip` 探測才發現台北實際有 **28,742** 站 —— 我們從專案第一天就只看到
 * 三分之一，而且 TDX 不會報錯，快取裡的殘缺資料還會被當成完整的存 24 小時。
 * 台中 14,050（漏 29%）同樣中招。
 *
 * 這裡守兩件事：
 *   1. **分頁**：一頁滿了就要繼續往下抓，不能把「剛好一頁」當成「全部」
 *   2. **精簡格式**：存進 KV 的是 array-of-arrays，不是 TDX 原始回應
 *
 * 為什麼兩件一起：資料變完整代表量變成三倍，若還是存原始格式，
 * 台北一個城市就 12 MB 起跳，六個城市在 128 MB 的 isolate 裡搜尋會很危險。
 * 壓成 array-of-arrays 之後每筆約 122 bytes，**資料完整了體積反而比以前小**。
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

/** 跟 src/tdx-endpoints.ts 的 STOP_PAGE_SIZE 一致 */
const PAGE = 10_000;

let tdxCalls = [];
let inFlight = 0;
let maxInFlight = 0;
/** 每個城市假裝有幾個站牌 */
let stopCount = {};

function makeStop(i) {
  return {
    StopUID: `TPE${i}`,
    StopID: String(i),
    StopName: { Zh_tw: `測試站${i}`, En: `Test Stop ${i}` },
    StopPosition: { PositionLat: 25.05, PositionLon: 121.52 },
    StopAddress: `中山北路1段${i}號`,
    Bearing: "N",
    City: "Taipei",
    LocationCityCode: "TPE",
    // 刻意放一個 TDX 其實不存在的欄位：2026-08-21 probe 證實 BusStop 沒有
    // LocationTown（$select 它會 400），所以 town 一定要在轉換中被丟掉。
    LocationTown: "中山區",
  };
}

const numParam = (u, name) => {
  const m = u.match(new RegExp(`\\$${name}=(\\d+)`));
  return m ? Number(m[1]) : undefined;
};

const cityOf = (u) => u.match(/\/City\/([A-Za-z]+)/)?.[1];

function installFakeFetch() {
  tdxCalls = [];
  inFlight = 0;
  maxInFlight = 0;
  stopCount = { Taipei: 1 };

  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }

    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    tdxCalls.push(u);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;

    let body = [];
    if (u.includes("/Bus/Stop/City/")) {
      const total = stopCount[cityOf(u)] ?? 0;
      const skip = numParam(u, "skip") ?? 0;
      const top = numParam(u, "top") ?? total;
      body = [];
      for (let i = skip; i < Math.min(total, skip + top); i++) body.push(makeStop(i));
    }
    return new Response(JSON.stringify(body), {
      headers: {
        "content-type": "application/json",
        // 額度充足，這裡不想驗限流，只驗分頁與格式
        "x-ratelimit-remaining-minute": "5",
        "ratelimit-reset": "60",
      },
    });
  };
}

function makeKV() {
  const store = new Map();
  return {
    store,
    puts: [],
    async get(key, type) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      return type === "json" ? JSON.parse(text) : text;
    },
    async put(key, value, options) {
      const text = typeof value === "string" ? value : new TextDecoder().decode(value);
      this.puts.push({ key, bytes: new TextEncoder().encode(text).byteLength, ttl: options?.expirationTtl });
      store.set(key, text);
    },
  };
}

const baseEnv = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

let kvKey;
/**
 * 注意：這裡**不能**用 `?cold=` 去重載 tdx-client。
 * tdx-endpoints 是用 `./tdx-client.js` 匯入的，帶 query 會變成另一個模組實體，
 * 清到的是沒人在用的那份快取，前一條測試留下的記憶體快取照樣命中，
 * 測試就會綠得莫名其妙（第一版寫錯就是這樣，KV 空的還以為是分頁壞了）。
 */
async function load() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  kvKey = client.kvKey;
  return await import("../dist/tdx-endpoints.js");
}

/** 從 KV 讀出某城市的精簡站牌陣列 */
function stopsInKv(kv, city) {
  const raw = kv.store.get(kvKey(`stops-compact/${city}`));
  assert.ok(raw !== undefined, `KV 應該有 ${city} 的精簡站牌`);
  return JSON.parse(raw).d;
}

const stopRequests = () => tdxCalls.filter((u) => u.includes("/Bus/Stop/City/"));

describe("站牌分頁", () => {
  beforeEach(installFakeFetch);

  test("★ 剛好一頁滿：要繼續往下抓，不能當成全部", async () => {
    // PAGE + 1 是最刁鑽的數字：只抓一頁的話會拿到滿滿 10,000 筆，
    // 看起來完全正常，其實少了最後一筆。真實世界的台北是少了 18,742 筆。
    const { warmCityStatic } = await load();
    stopCount = { Taipei: PAGE + 1 };
    const kv = makeKV();

    await warmCityStatic({ ...baseEnv(), CACHE: kv }, "Taipei");

    const reqs = stopRequests();
    assert.equal(reqs.length, 2, `應該打 2 頁，實際 ${reqs.length}`);
    assert.ok(reqs[0].includes("$skip=0"), `第一頁要 $skip=0，實際 ${reqs[0]}`);
    assert.ok(reqs[1].includes(`$skip=${PAGE}`), `第二頁要 $skip=${PAGE}，實際 ${reqs[1]}`);
    assert.equal(stopsInKv(kv, "Taipei").length, PAGE + 1, "兩頁都要進快取");
  });

  test("沒滿一頁就停手，不多打一個空的 request", async () => {
    const { warmCityStatic } = await load();
    stopCount = { Taipei: 3 };
    const kv = makeKV();

    await warmCityStatic({ ...baseEnv(), CACHE: kv }, "Taipei");

    assert.equal(stopRequests().length, 1, "小縣市不該被分頁拖累額度");
    assert.equal(stopsInKv(kv, "Taipei").length, 3);
  });

  test("★ 分頁之間仍然是循序的，不會偷偷併發", async () => {
    // TDX 每分鐘只有 5 次。分頁讓「一個城市」從 1 個 request 變成最多 3 個，
    // 如果這幾頁是併發的，就等於把 2026-08-20 那次 429 全滅的原因搬回來。
    const { warmCityStatic } = await load();
    stopCount = { Taipei: PAGE * 2 + 1 };

    await warmCityStatic({ ...baseEnv(), CACHE: makeKV() }, "Taipei");

    assert.equal(stopRequests().length, 3);
    assert.equal(maxInFlight, 1, `同時最多 1 個 request，實際 ${maxInFlight}`);
  });

  test("★ 使用者路徑**不**分頁：一個城市只打一個 request", async () => {
    // 這條是 2026-08-21 線上事故的直接產物。
    // 分頁之後冷快取的一次 /search 需要 10 到 20 個 TDX request，而 TDX 每分鐘
    // 只有 5 次 —— 在額度上不可能完成。實測：106 秒、HTTP 502、六都全滅。
    // 所以完整性交給 cron，使用者路徑只抓第一頁並誠實標記。
    const { searchStopsByName } = await load();
    stopCount = { Taipei: PAGE + 1, NewTaipei: 1, Taoyuan: 1, Taichung: 1, Tainan: 1, Kaohsiung: 1 };

    const r = await searchStopsByName({ ...baseEnv(), CACHE: makeKV() }, "測試站0");

    const taipeiReqs = stopRequests().filter((u) => u.includes("/City/Taipei"));
    assert.equal(taipeiReqs.length, 1, `台北該只打 1 個 request，實際 ${taipeiReqs.length}`);
    assert.equal(stopRequests().length, 6, "六個城市各一發，不多不少");
    assert.deepEqual(r.truncatedCities, ["Taipei"], "只有滿一頁的台北該被標成不完整");
  });

  test("★ 標記不完整，不是靜默給一部分", async () => {
    const { searchStopsByName } = await load();
    stopCount = { Taipei: PAGE, NewTaipei: 3, Taoyuan: 0, Taichung: 0, Tainan: 0, Kaohsiung: 0 };

    const r = await searchStopsByName({ ...baseEnv(), CACHE: makeKV() }, "測試站");

    assert.deepEqual(r.truncatedCities, ["Taipei"]);
    assert.deepEqual(r.failedCities, [], "拿得到資料就不是 failed —— 兩件事不能混為一談");
  });

  test("小縣市第一頁就是全部：不標不完整，而且升格成完整版快取", async () => {
    // 花蓮 350 站就是這種。若把它也當成「只有第一頁」，它會每小時被重抓一次。
    const { searchStopsByName } = await load();
    stopCount = { Taipei: 0, NewTaipei: 0, Taoyuan: 0, Taichung: 0, Tainan: 0, Kaohsiung: 350 };
    const kv = makeKV();

    const r = await searchStopsByName({ ...baseEnv(), CACHE: kv }, "測試站");

    assert.deepEqual(r.truncatedCities, []);
    assert.equal(stopsInKv(kv, "Kaohsiung").length, 350, "該存進完整版的 key");
  });

  test("★ cron 已經寫過完整版時，使用者路徑 0 個 TDX request", async () => {
    const { warmCityStatic, searchStopsByName } = await load();
    stopCount = { Taipei: PAGE + 1 };
    const kv = makeKV();
    const env = { ...baseEnv(), CACHE: kv };

    await warmCityStatic(env, "Taipei"); // cron：分頁抓完整
    assert.equal(stopsInKv(kv, "Taipei").length, PAGE + 1);

    const { warmCityStatic: _w, searchStopsByName: search2 } = await load(); // 冷 isolate
    stopCount = { Taipei: PAGE + 1, NewTaipei: 0, Taoyuan: 0, Taichung: 0, Tainan: 0, Kaohsiung: 0 };
    const before = stopRequests().length;

    const r = await search2(env, "測試站0");

    const taipeiReqs = stopRequests().slice(before).filter((u) => u.includes("/City/Taipei"));
    assert.equal(taipeiReqs.length, 0, "完整版在 KV 裡，不該再打台北");
    assert.deepEqual(r.truncatedCities, [], "有完整版就不該標成不完整");
  });

  test("★ 站點詳情：第一頁找不到就補完整個城市，不能直接回 404", async () => {
    // 台北 28,742 站，第一頁只裝得下 10,000。直接回 404 會變成
    //「搜尋列得出來的站，點進去說不存在」。
    const { getStopDetail } = await load();
    stopCount = { Taipei: PAGE + 5 };

    const detail = await getStopDetail({ ...baseEnv(), CACHE: makeKV() }, `TPE${PAGE + 2}`);

    assert.ok(detail, "第二頁的站也要查得到");
    assert.equal(detail.stopId, `TPE${PAGE + 2}`);
    // 3 = 使用者路徑的第一頁 + 補完時從頭重抓的兩頁。
    // 第一頁確實被重抓了一次，我們**刻意不省** —— 要省就得把先前那一頁傳進去，
    // 於是快取裡會混著兩個時間點抓的資料。為了省一個 request 換來這種不一致不划算。
    // 上限是「第一頁 + 完整重抓（最多 3 頁）= 4 個」，單一城市，仍在一分鐘額度內。
    assert.equal(stopRequests().length, 3, `實際 ${stopRequests().length}`);
  });
});

describe("精簡站牌格式", () => {
  beforeEach(installFakeFetch);

  test("★ 進 KV 的是 array-of-arrays，不是 TDX 原始物件", async () => {
    const { warmCityStatic } = await load();
    stopCount = { Taipei: 5 };
    const kv = makeKV();

    await warmCityStatic({ ...baseEnv(), CACHE: kv }, "Taipei");

    const rows = stopsInKv(kv, "Taipei");
    assert.ok(Array.isArray(rows[0]), "每一筆該是陣列，不是物件");
    assert.equal(rows[0].length, 8, "欄位數固定 8 個（改動要升 KV_PREFIX）");
    assert.equal(rows[0][0], "TPE0", "第 0 格是 StopUID");
    assert.equal(rows[0][1], "測試站0");
    assert.equal(rows[0][7], "Taipei", "城市在壓縮時就解析好，存的不是原始代碼");
    assert.equal(rows[0].includes("中山區"), false, "TDX 沒有的欄位不該混進精簡格式");
  });

  test("★ 精簡後明顯比原始回應小 —— 這是資料變三倍還裝得下的前提", async () => {
    const { warmCityStatic } = await load();
    stopCount = { Taipei: 2000 };
    const kv = makeKV();

    await warmCityStatic({ ...baseEnv(), CACHE: kv }, "Taipei");

    const compactBytes = kv.puts.find((p) => p.key.includes("stops-compact")).bytes;
    const rawBytes = new TextEncoder().encode(
      JSON.stringify(Array.from({ length: 2000 }, (_, i) => makeStop(i))),
    ).byteLength;

    assert.ok(
      compactBytes < rawBytes / 2,
      `精簡格式該小於原始的一半：實際 ${compactBytes} vs ${rawBytes}`,
    );
  });

  test("查詢路徑讀得懂精簡格式，欄位不能在轉換中掉光", async () => {
    const { searchStopsByName } = await load();
    stopCount = { Taipei: 1, NewTaipei: 0, Taoyuan: 0, Taichung: 0, Tainan: 0, Kaohsiung: 0 };

    const { stops } = await searchStopsByName({ ...baseEnv(), CACHE: makeKV() }, "測試站0");
    const s = stops.find((x) => x.stopId === "TPE0");

    assert.ok(s, "應該搜得到");
    assert.equal(s.stopNameZh, "測試站0");
    assert.equal(s.stopNameEn, "Test Stop 0");
    assert.equal(s.city, "Taipei");
    assert.equal(s.bearing, "N");
    assert.equal(s.address, "中山北路1段0號");
    assert.equal(s.lat, 25.05);
    assert.equal(s.lon, 121.52);
    assert.equal(s.town, undefined, "TDX 沒有 LocationTown，不能憑空生一個行政區出來");
  });
});

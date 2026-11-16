/**
 * cron 的額度預算行為（ADR-031）。
 *
 * 背景：2026-08-25 TDX 金鑰因月點數用盡被停權，而 cron 從八月到 11/14 都沒改 ——
 * 等於每個月點數一重置就在四五天內燒光，服務一個月只能用四五天。
 *
 * 根因是兩個沒有推導過的數字疊在一起：
 *   - `TTL_*` 是 24 小時（理由只是「一天」）
 *   - cron 每小時一班、每班 3 個縣市
 * 結果每個縣市每天被抓 4.2 次，去維護一份只需要抓 1 次的資料。
 *
 * 這裡守三件事：
 *   1. **沒缺就不抓** —— TTL 就是刷新週期，key 還在就不該碰
 *   2. **只補缺，輪替表不填滿名額** —— 填滿會讓縮小清單反而變成每小時全熱
 *   3. **TTL 是預算算出來的 7 天**，改動要先算帳
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

let calls = [];

function installFakeFetch() {
  calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    calls.push(u);
    return new Response(JSON.stringify([]), {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining-minute": "5",
        "ratelimit-reset": "60",
      },
    });
  };
}

/** 假 KV。seededCities 指定哪些縣市「已有完整版站牌」 */
function makeKV(seededCities = []) {
  const store = new Map();
  for (const c of seededCities) {
    store.set(`tdx:v2:stops-compact/${c}`, JSON.stringify({ d: [], e: Date.now() + 9e8 }));
  }
  return {
    store,
    puts: [],
    async list({ prefix }) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
    async get(key, type) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value, options) {
      const text = typeof value === "string" ? value : new TextDecoder().decode(value);
      this.puts.push({ key, ttl: options?.expirationTtl });
      store.set(key, text);
    },
  };
}

const baseEnv = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

async function fresh() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  return await import("../dist/tdx-endpoints.js");
}

const AN_HOUR = Date.UTC(2026, 10, 14, 7, 0, 0);

describe("沒缺就不抓", () => {
  beforeEach(installFakeFetch);

  test("★ 全部縣市都還在有效期內 → 0 個 TDX request", async () => {
    // 這是整個 ADR-031 的核心。先前會用輪替表把名額填滿到 CITIES_PER_RUN，
    // 於是每小時都重抓 —— 清單縮到 3 個之後那等於每天 24 次，比縮之前更糟。
    const { warmScheduledCities, WARM_CITIES } = await fresh();
    const env = { ...baseEnv(), CACHE: makeKV([...WARM_CITIES]) };

    const summary = await warmScheduledCities(env, AN_HOUR);

    assert.equal(calls.length, 0, `不該打任何 TDX request，實際打了 ${calls.length} 個`);
    assert.deepEqual(summary.cities, []);
  });

  test("★ 只補缺，不用輪替表把名額填滿", async () => {
    const { warmScheduledCities, WARM_CITIES, CITIES_PER_RUN } = await fresh();
    const stillWarm = WARM_CITIES.slice(1); // 只有第一個縣市過期
    const env = { ...baseEnv(), CACHE: makeKV(stillWarm) };

    const summary = await warmScheduledCities(env, AN_HOUR);

    assert.deepEqual(summary.cities, [WARM_CITIES[0]], "只該熱那個缺的");
    assert.ok(
      summary.cities.length < CITIES_PER_RUN,
      `名額是 ${CITIES_PER_RUN} 但只缺 1 個，不該填滿`,
    );
  });

  test("一次最多還是 CITIES_PER_RUN 個，缺很多也不讓一班無限膨脹", async () => {
    const { warmScheduledCities, CITIES_PER_RUN } = await fresh();
    const env = { ...baseEnv(), CACHE: makeKV([]) }; // 全缺

    const summary = await warmScheduledCities(env, AN_HOUR);

    assert.ok(summary.cities.length <= CITIES_PER_RUN, `實際 ${summary.cities.length}`);
  });

  test("★ 盤點不出來時退回輪替表，不能變成永遠不預熱", async () => {
    // 沒綁 KV（本機）或 list 爆掉時，citiesWithFullStops 回 null。
    // 若把 null 當成「沒缺」，cron 就永遠不會做事 —— 比做錯更難發現。
    const { warmScheduledCities } = await fresh();

    const summary = await warmScheduledCities(baseEnv(), AN_HOUR);

    assert.ok(summary.cities.length > 0, "盤點不出來仍要照輪替表預熱");
    assert.ok(calls.length > 0, "而且要真的去抓");
  });
});

describe("TTL 是預算算出來的", () => {
  beforeEach(installFakeFetch);

  test("★ 寫進 KV 的靜態資料 TTL 是 7 天", async () => {
    // 這條是 tripwire。TTL 直接決定月消耗：
    //   全縣市跑完一輪約 20-24 MB（實測 85-100 MB/日 ÷ 每日 4.2 次）
    //   TTL 7 天 → 每月約 4.3 輪 → 86-103 MB，對 400 MB 有 3.9-4.7 倍邊際
    // 改小這個數字就是按比例放大月消耗，請先算帳再改，不要只改這裡的期望值。
    const { warmCityStatic } = await fresh();
    const kv = makeKV();

    await warmCityStatic({ ...baseEnv(), CACHE: kv }, "Taipei");

    const ttls = [...new Set(kv.puts.map((p) => p.ttl))];
    assert.deepEqual(ttls, [7 * 86400], `實際寫入的 TTL：${ttls.join(", ")}`);
  });
});

describe("預熱清單的額度帳", () => {
  test("★ 清單維持小規模 —— 加縣市回來要先算額度", async () => {
    // 2026-11-14 從 17 個縮到 3 個（ADR-031）。預熱 17 個縣市是在為一個
    // 不存在的全國使用者群每天付費。這條擋的是「涵蓋多一點比較好」的直覺。
    const { WARM_CITIES } = await fresh();

    assert.equal(
      WARM_CITIES.length,
      3,
      "改動預熱清單請同時更新 ADR-031 的額度算式，並在 12/1 之後用實測數字支撐",
    );
    assert.equal(new Set(WARM_CITIES).size, WARM_CITIES.length, "清單有重複");
  });

  test("不在預熱清單的縣市仍然查得到（走 lazy），這是刻意的", async () => {
    // ADR-023 讓使用者路徑只抓第一頁並標 truncatedCities，所以縮小預熱清單
    // 是「第一次查比較慢」，不是「查不到」。沒有那層鋪路，這個改動不能做。
    const { citiesNear, WARM_CITIES } = await fresh();
    const warmed = new Set(WARM_CITIES);

    const lazy = citiesNear(23.99, 120.68).filter((c) => !warmed.has(c)); // 台中
    assert.ok(lazy.length > 0, "台中一帶應該有縣市是走 lazy 的");
  });
});

describe("拿不到 token 就整班放棄", () => {
  beforeEach(installFakeFetch);

  /** 讓 token endpoint 回指定狀態 */
  function tokenFails(status, body) {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/token")) {
        return new Response(body, { status, headers: { "content-type": "application/json" } });
      }
      return real(url, init);
    };
  }

  test("★ token 拿不到時，一班只試一次，不是每個縣市各試一次", async () => {
    // 2026-11-15 線上實測：停權期間每班印三份一模一樣的 429，因為
    // getTdxToken 失敗不快取、三個縣市各自重試。一天 72 次註定失敗的 auth 請求。
    const { warmScheduledCities } = await fresh();
    let tokenAttempts = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/token")) {
        tokenAttempts++;
        return new Response('{"message":"API rate limit exceeded"}', { status: 429 });
      }
      return real(url, init);
    };

    const summary = await warmScheduledCities({ ...baseEnv(), CACHE: makeKV([]) }, AN_HOUR);

    assert.equal(tokenAttempts, 1, `token 只該試一次，實際 ${tokenAttempts} 次`);
    assert.equal(calls.length, 0, "不該有任何資料請求");
    assert.deepEqual(summary.cities, []);
  });

  test("★ 放棄的原因要留在 summary 裡，不能跟「沒缺」長得一樣", async () => {
    // cities: [] 有兩種完全不同的意思：「每個縣市都還新鮮」與「整班根本沒開始」。
    // 混在一起的話，log 看起來會像「一切正常，無事可做」。
    const { warmScheduledCities } = await fresh();
    tokenFails(429, '{"message":"API rate limit exceeded"}');

    const aborted = await warmScheduledCities({ ...baseEnv(), CACHE: makeKV([]) }, AN_HOUR);
    assert.ok(aborted.abortedReason, "放棄要有原因");
    assert.match(aborted.abortedReason, /429/);

    // 對照：真的沒缺的那種空
    installFakeFetch();
    const { warmScheduledCities: w2, WARM_CITIES } = await fresh();
    const idle = await w2({ ...baseEnv(), CACHE: makeKV([...WARM_CITIES]) }, AN_HOUR);
    assert.deepEqual(idle.cities, []);
    assert.equal(idle.abortedReason, undefined, "沒缺不是「放棄」");
  });

  test("token 正常時不受影響", async () => {
    const { warmScheduledCities } = await fresh();

    const summary = await warmScheduledCities({ ...baseEnv(), CACHE: makeKV([]) }, AN_HOUR);

    assert.ok(summary.cities.length > 0);
    assert.equal(summary.abortedReason, undefined);
  });
});

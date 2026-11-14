/**
 * cron 預熱清單測試。
 *
 * 最重要的是那條 invariant：**citiesNear() 可能回傳的每一個縣市，都必須被
 * 預熱清單涵蓋**。漏掉的話那個縣市的使用者就會踩冷啟動（實測約 5 秒），
 * 而且完全不會有任何錯誤訊息，只是慢。
 *
 * 這些都是純函式，不需要 mock fetch。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  citiesNear,
  citiesToWarm,
  WARM_CITIES,
  CITIES_PER_RUN,
  MAJOR_CITIES,
  orderedWarmTargets,
  citiesWithFullStops,
} from "../dist/tdx-endpoints.js";

/** 掃過台灣本島 + 離島的經緯度範圍，收集 citiesNear 所有可能的回傳值 */
function allCitiesNearCanReturn() {
  const seen = new Set();
  for (let lat = 21.5; lat <= 25.5; lat += 0.05) {
    for (let lon = 119.5; lon <= 122.5; lon += 0.05) {
      for (const c of citiesNear(lat, lon)) seen.add(c);
    }
  }
  return seen;
}

/** 模擬一整天 24 班 cron */
function aDayOfRuns() {
  return Array.from({ length: 24 }, (_, h) =>
    citiesToWarm(Date.UTC(2026, 7, 21, h, 0, 0)),
  );
}

describe("預熱清單涵蓋率", () => {
  test("★ citiesNear 可能回傳的每個縣市，都要在預熱清單裡", () => {
    const seen = allCitiesNearCanReturn();
    const warmed = new Set(WARM_CITIES);
    const missing = [...seen].filter((c) => !warmed.has(c));

    assert.deepEqual(
      missing,
      [],
      `這些縣市 citiesNear 會回傳但沒被預熱，使用者會踩冷啟動：${missing.join(", ")}`,
    );
  });

  test("預熱清單裡沒有 citiesNear 永遠不會回傳的縣市（避免浪費額度）", () => {
    const seen = allCitiesNearCanReturn();
    const useless = WARM_CITIES.filter((c) => !seen.has(c));

    assert.deepEqual(useless, [], `這些縣市預熱了但 citiesNear 不會用到：${useless.join(", ")}`);
  });

  test("總共 17 個縣市，沒有重複", () => {
    assert.equal(WARM_CITIES.length, 17);
    assert.equal(new Set(WARM_CITIES).size, 17, "清單裡有重複");
  });
});

describe("每小時輪替", () => {
  test("每班固定 3 個城市", () => {
    for (const run of aDayOfRuns()) {
      assert.equal(run.length, CITIES_PER_RUN);
      assert.equal(new Set(run).size, CITIES_PER_RUN, "同一班內有重複城市");
    }
  });

  test("★ 一天 24 班要涵蓋全部 17 個縣市，一個都不能漏", () => {
    const covered = new Set(aDayOfRuns().flat());
    const missed = WARM_CITIES.filter((c) => !covered.has(c));

    assert.deepEqual(
      missed,
      [],
      `這些縣市一整天都沒被輪到：${missed.join(", ")}（檢查 CITIES_PER_RUN 與清單長度是否互質）`,
    );
  });

  test("每個縣市一天至少熱到 2 次，TTL 24h 才有餘裕", () => {
    const counts = new Map();
    for (const c of aDayOfRuns().flat()) counts.set(c, (counts.get(c) ?? 0) + 1);
    const thin = WARM_CITIES.filter((c) => (counts.get(c) ?? 0) < 2);

    assert.deepEqual(thin, [], `這些縣市一天只熱到不到 2 次：${thin.join(", ")}`);
  });

  test("★ 每班的 TDX request 數要小到能在幾分鐘內跑完", () => {
    // 每城市 3 支 API。TDX 是每分鐘 5 次，RESERVE_FOR_USERS = 3 讓預熱每個
    // 60 秒視窗只能發 2 次，所以 request 數直接決定這一班要跑多久。
    // 2026-08-21 本機實測：9 個 request 約 4 分鐘（不是原本註解寫的 3 分鐘）。
    //
    // ⚠️ 這條測試只檢查數量，**沒有真的量時間**。上面的換算是實測值，
    // 改動 RESERVE_FOR_USERS 或 CITIES_PER_RUN 後要重新實測，不要沿用這個數字。
    for (const run of aDayOfRuns()) {
      const n = run.length * 3;
      assert.ok(
        n <= 12,
        `一班 ${n} 個 request 太多。每分鐘只有 5 次額度，這班會跑超過 Cloudflare ` +
          "scheduled worker 能接受的時間。",
      );
    }
  });

  test("分組只看 UTC 小時，不依賴 cron 字串", () => {
    const a = citiesToWarm(Date.UTC(2026, 7, 21, 5, 0, 0));
    const b = citiesToWarm(Date.UTC(2026, 7, 21, 5, 59, 0));
    assert.deepEqual(a, b, "同一小時內應該是同一組");

    const c = citiesToWarm(Date.UTC(2026, 7, 21, 6, 0, 0));
    assert.notDeepEqual(a, c, "跨小時應該換組");
  });

  test("6 都排在每天最前面幾班", () => {
    const firstTwoRuns = [...citiesToWarm(Date.UTC(2026, 7, 21, 0, 0, 0)),
                          ...citiesToWarm(Date.UTC(2026, 7, 21, 1, 0, 0))];
    for (const c of MAJOR_CITIES) {
      assert.ok(firstTwoRuns.includes(c), `${c} 應該排在每天最前面兩班`);
    }
  });
});

describe("記憶體保護", () => {
  test("★ MAJOR_CITIES 不可以跟著預熱清單擴大", () => {
    // searchStopsByName 會把 MAJOR_CITIES 每個城市的完整站點載進記憶體，
    // 一個約 4 MB，Worker 上限 128 MB。這條測試是防止有人為了「順便」
    // 把搜尋範圍也擴到 17 個縣市。
    assert.equal(
      MAJOR_CITIES.length,
      6,
      "MAJOR_CITIES 被改動了。它是搜尋 fan-out 清單，每多一個城市就多約 4 MB 記憶體，" +
        "擴大前請先確認 Worker 的 128 MB 上限撐得住。預熱請改 WARM_CITIES。",
    );
  });
});

// ──────────────────────────────────────────────────
// 補缺優先（2026-08-21 加）
//
// 起因：升 KV v2 之後所有站牌快取瞬間全空，而輪替表是死的
// `(hour × 3) mod 17`，台北剛好排在要等到 UTC 11:00 的位置 ——
// 空等五小時，期間台北使用者只拿得到第一頁。
// KV 升版這件事以後還會再發生，所以讓 cron 自己去補空的。
// ──────────────────────────────────────────────────
describe("補缺優先", () => {
  test("★ 缺完整版的縣市排在輪替表前面", () => {
    const rotation = ["Tainan", "Kaohsiung", "Hsinchu"];
    const missing = ["Taipei", "NewTaipei"];

    const out = orderedWarmTargets(rotation, missing, 3);

    assert.deepEqual(out, ["Taipei", "NewTaipei", "Tainan"]);
  });

  test("都不缺的時候，行為跟原本的純輪替一模一樣", () => {
    const rotation = ["Tainan", "Kaohsiung", "Hsinchu"];

    assert.deepEqual(orderedWarmTargets(rotation, [], 3), rotation);
  });

  test("★ 全部都缺時，第一班就要補到台北", () => {
    // 這正是升 v2 當下的狀況。台北是 WARM_CITIES 第一個，
    // 所以它從「等五小時」變成「等一小時」—— 這條就是那個承諾。
    const out = orderedWarmTargets(citiesToWarm(Date.UTC(2026, 7, 21, 6)), [...WARM_CITIES]);

    assert.equal(out[0], "Taipei");
    assert.equal(out.length, CITIES_PER_RUN);
  });

  test("不會重複：同時出現在缺與輪替裡的縣市只排一次", () => {
    const out = orderedWarmTargets(["Taipei", "NewTaipei"], ["Taipei"], 3);

    assert.deepEqual(out, ["Taipei", "NewTaipei"]);
  });

  test("上限就是上限 —— 缺很多也不能讓一班無限膨脹", () => {
    // 一班的長度要可預測，否則截止時間保護會變成常態，log 就沒人看了
    const out = orderedWarmTargets([], [...WARM_CITIES], CITIES_PER_RUN);

    assert.equal(out.length, CITIES_PER_RUN);
  });

  test("★ 缺的補完之前，每一班都會排在前面（不會被輪替表擠掉）", () => {
    // 模擬連續 6 班，缺 Taipei/NewTaipei/Taoyuan 都沒被補到的情況
    const missing = ["Taipei", "NewTaipei", "Taoyuan"];
    for (let h = 0; h < 6; h++) {
      const out = orderedWarmTargets(citiesToWarm(Date.UTC(2026, 7, 21, h)), missing);
      assert.deepEqual(
        out.slice(0, 3),
        missing,
        `第 ${h} 班應該還是先補缺，實際 ${out.join(",")}`,
      );
    }
  });
});

describe("KV 盤點", () => {
  const envWith = (keys, opts = {}) => ({
    CACHE: {
      async list({ prefix, cursor }) {
        if (opts.throws) throw new Error("KV list boom");
        const all = keys.filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
        if (!opts.pageSize) return { keys: all, list_complete: true };
        // 分頁：驗證 cursor 有被正確帶回去
        const start = cursor ? Number(cursor) : 0;
        const page = all.slice(start, start + opts.pageSize);
        const end = start + opts.pageSize;
        return end >= all.length
          ? { keys: page, list_complete: true }
          : { keys: page, list_complete: false, cursor: String(end) };
      },
    },
  });

  test("★ 只讀 key 名，不把 value 搬回來", async () => {
    // 這是這個做法的全部重點：17 個縣市的 value 加起來 20 MB 以上，
    // 為了回答「有沒有」而把它們讀進 isolate 記憶體是本末倒置。
    let getCalls = 0;
    const env = envWith(["tdx:v2:stops-compact/Taipei"]);
    env.CACHE.get = async () => {
      getCalls++;
      return null;
    };

    await citiesWithFullStops(env);

    assert.equal(getCalls, 0, "不該呼叫 KV get");
  });

  test("認得出哪些縣市有完整版", async () => {
    const env = envWith([
      "tdx:v2:stops-compact/Taipei",
      "tdx:v2:stops-compact/Tainan",
      "tdx:v2:stops-page1/NewTaipei", // 只有第一頁，不算
      "tdx:v2:/v2/Bus/Route/City/Taipei?$top=9999&$format=JSON",
    ]);

    const got = await citiesWithFullStops(env);

    assert.deepEqual([...got].sort(), ["Tainan", "Taipei"]); // sort 後 Tainan 在前
  });

  test("★ 只有第一頁的縣市要算成「缺」", async () => {
    // 不然升版後那些被使用者路徑寫進去的 page1 key 會讓 cron 以為補過了
    const env = envWith(["tdx:v2:stops-page1/Taipei"]);

    assert.equal((await citiesWithFullStops(env)).has("Taipei"), false);
  });

  test("KV 分頁：list_complete 為 false 時要帶 cursor continue", async () => {
    const env = envWith(
      WARM_CITIES.map((c) => `tdx:v2:stops-compact/${c}`),
      { pageSize: 5 },
    );

    assert.equal((await citiesWithFullStops(env)).size, WARM_CITIES.length);
  });

  test("★ 盤點失敗回 null（不知道），不是空集合（確定沒有）", async () => {
    // 這個分別是有代價的：把「不知道」當成「全部都缺」的話，每一班都會挑到
    // WARM_CITIES 最前面那三個，**輪替表等於死掉，其餘 14 個縣市永遠不會被預熱**。
    // 那比不做這個功能還糟。
    assert.equal(await citiesWithFullStops(envWith([], { throws: true })), null);
  });

  test("★ 沒綁 KV 時回 null（本機開發），不是空集合", async () => {
    assert.equal(await citiesWithFullStops({}), null);
  });

  test("真的一個都沒有時回空集合 —— 那才是「確定全部都缺」", async () => {
    const got = await citiesWithFullStops(envWith([]));
    assert.ok(got instanceof Set);
    assert.equal(got.size, 0);
  });

  test("★ 盤點不出來的時候，輪替表要照常運作", async () => {
    // 這條守的是上面那個分別的實際後果。
    const hours = [0, 1, 2, 3, 4, 5];
    const picked = new Set();
    for (const h of hours) {
      const warmed = await citiesWithFullStops({}); // null = 不知道
      const missing = warmed === null ? [] : WARM_CITIES.filter((c) => !warmed.has(c));
      for (const c of orderedWarmTargets(citiesToWarm(Date.UTC(2026, 7, 21, h)), missing)) {
        picked.add(c);
      }
    }
    assert.ok(
      picked.size > CITIES_PER_RUN,
      `六班應該輪到多個不同縣市，實際只有 ${[...picked].join(",")} —— 輪替表死掉了`,
    );
  });
});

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
  // ⚠️ 這一節在 2026-11-14 被重寫（ADR-031）。
  //
  // 原本的 invariant 是「citiesNear 可能回傳的每個縣市都要在預熱清單裡」，
  // 依據是 ADR-008（不預熱就會踩冷啟動）。那條**已被刻意推翻** —— 預熱 17 個
  // 縣市的額度代價是金鑰每月被停權，而 ADR-023 之後非預熱縣市仍然查得到
  // （第一頁 + truncatedCities）。涵蓋率不再是 invariant，額度才是。
  //
  // 新的保證在 test/warm-budget.test.mjs。這裡只留仍然成立的那兩條。

  test("預熱清單裡沒有 citiesNear 永遠不會回傳的縣市（避免浪費額度）", () => {
    const seen = allCitiesNearCanReturn();
    const useless = WARM_CITIES.filter((c) => !seen.has(c));

    assert.deepEqual(useless, [], `這些縣市預熱了但 citiesNear 不會用到：${useless.join(", ")}`);
  });

  test("清單沒有重複", () => {
    assert.equal(new Set(WARM_CITIES).size, WARM_CITIES.length, "清單裡有重複");
  });
});

describe("輪替表（現在只是 fallback）", () => {
  // ⚠️ 這一節在 2026-11-14 整節重寫（ADR-031）。
  //
  // citiesToWarm 原本是預熱的**主演算法**：17 個縣市、每班 3 個、用 UTC 小時
  // 當 offset 滑動，靠 gcd(3,17)=1 保證一天涵蓋全部。現在涵蓋改由「補缺」
  // 保證（key 過期才補），輪替表只在**盤點不出來**時當 fallback。
  //
  // 原本這裡有四條測試是綠的但已經在說謊：
  //   「一天 24 班要涵蓋全部 17 個縣市」 → 清單只有 3 個，標題是假的
  //   「每個縣市一天至少熱到 2 次」       → 跟 ADR-031 完全相反，現在要的是
  //                                        每 7 天 1 次
  //   「6 都排在每天最前面幾班」         → 清單裡沒有 6 都的概念了
  //   「跨小時應該換組」                 → 清單 ≤ 每班名額，每班都是同一組
  // 綠燈不代表測試還在描述這個系統。

  test("回傳的縣市都在預熱清單裡", () => {
    for (const run of aDayOfRuns()) {
      for (const c of run) {
        assert.ok(WARM_CITIES.includes(c), `${c} 不在 WARM_CITIES 裡`);
      }
    }
  });

  test("同一班內不重複", () => {
    for (const run of aDayOfRuns()) {
      assert.equal(new Set(run).size, run.length, `同一班有重複：${run.join(",")}`);
    }
  });

  test("清單比每班名額短時，fallback 回整份清單", () => {
    // 這是現在的實際情形（3 個縣市、名額 3）。fallback 要能把全部補上，
    // 否則盤點不出來的那幾班會漏掉縣市。
    if (WARM_CITIES.length > CITIES_PER_RUN) return; // 清單變長時這條不適用
    for (const run of aDayOfRuns()) {
      assert.deepEqual([...run].sort(), [...WARM_CITIES].sort());
    }
  });

  test("★ 每班的 TDX request 數要小到能在幾分鐘內跑完", () => {
    // 每城市 3 支 API。TDX 每分鐘 5 次，RESERVE_FOR_USERS = 3 讓預熱每個
    // 60 秒視窗只能發 2 次，所以 request 數直接決定這一班要跑多久。
    // 2026-08-21 本機實測：9 個 request 約 4 分鐘。
    //
    // ⚠️ 這條只檢查數量，**沒有真的量時間**。改動 RESERVE_FOR_USERS 或
    // CITIES_PER_RUN 後要重新實測，不要沿用這個數字。
    for (const run of aDayOfRuns()) {
      const n = run.length * 3;
      assert.ok(n <= 12, `一班 ${n} 個 request 太多，會跑超過 scheduled worker 能接受的時間。`);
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

});

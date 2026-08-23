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

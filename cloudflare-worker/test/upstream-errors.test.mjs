/**
 * 上游失敗的語意測試。
 *
 * 背景：2026-08-20 憑證貼錯欄位時，線上 API 回的是 **HTTP 200、20 筆站牌、
 * routes 全空**。從回應完全看不出上游有問題，只有 `wrangler tail` 查得到。
 * 前端也分不出「附近真的沒站牌」與「TDX 掛了」。
 *
 * 同一天 `/health` 也在說謊：它只檢查兩個環境變數非空，所以憑證錯的時候
 * 照樣回 `source: tdx`，把排查方向整個帶偏。
 *
 * 這裡守三件事：
 *   1. 上游全掛 → 502，不是 200 加空陣列
 *   2. 部分失敗 → 照常回資料，但要在回應裡明講哪些縣市有問題
 *   3. /health 真的去換 token，憑證錯就回 503
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

/** 哪些 URL 片段要回錯誤 */
let failPatterns = [];
/** false | "invalid" | "ratelimited" | "rejected" */
let tokenFails = false;

const STOP_TPE1 = {
  StopUID: "TPE1",
  StopID: "1",
  StopName: { Zh_tw: "中山市場", En: "Zhongshan Market" },
  StopPosition: { PositionLat: 25.05, PositionLon: 121.52 },
  StopAddress: "中山北路1段85號",
  Bearing: "N",
  LocationCityCode: "TPE",
};

function installFakeFetch() {
  failPatterns = [];
  tokenFails = false;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      if (tokenFails === "ratelimited") {
        return new Response('{"message":"API rate limit exceeded"}', { status: 429 });
      }
      if (tokenFails === "rejected") {
        // 實測（2026-08-25）：正確 id + 錯 secret，以及正確憑證但帳號因月點數
        // 用盡被停權，token endpoint 都回這同一個 unauthorized_client，分不出來。
        return new Response(
          '{"error":"unauthorized_client","error_description":"Invalid client credentials"}',
          { status: 400 },
        );
      }
      if (tokenFails) {
        // 只有 client_id 本身打錯才會回 invalid_client（實測 wrong id）
        return new Response('{"error":"invalid_client"}', { status: 400 });
      }
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (failPatterns.some((p) => u.includes(p))) {
      return new Response("boom", { status: 500 });
    }
    const body = u.includes("/Bus/Stop/") ? [STOP_TPE1] : [];
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  };
}

const env = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});
const mockEnv = () => ({ ALLOWED_ORIGINS: "*" });

async function fresh() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  const endpoints = await import("../dist/tdx-endpoints.js");
  const worker = (await import("../dist/index.js")).default;
  return { client, endpoints, worker };
}

const req = (path) => new Request(`https://example.com${path}`);

describe("上游全掛 → 502", () => {
  beforeEach(installFakeFetch);

  test("★ nearby：所有城市都失敗時回 502，不是 200 加空陣列", async () => {
    const { worker } = await fresh();
    failPatterns = ["/Bus/Stop/"]; // 三個城市的站點清單全掛

    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env());
    const body = await res.json();

    assert.equal(res.status, 502, `應該回 502，實際 ${res.status}，body=${JSON.stringify(body)}`);
    assert.equal(body.error, "upstream unavailable");
    assert.ok(Array.isArray(body.failedCities) && body.failedCities.length > 0, "要列出失敗的城市");
  });

  test("★ 改動前的行為對照：以前這種情況回的是 200 加空 stops", async () => {
    // 這條測試存在的意義是把「舊行為為什麼不可接受」寫死下來：
    // 200 + stops:[] 跟「附近真的沒站牌」長得一模一樣，前端無從分辨。
    const { worker } = await fresh();
    failPatterns = ["/Bus/Stop/"];

    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env());
    const body = await res.json();

    assert.notEqual(res.status, 200, "上游全掛絕不能回 200");
    assert.ok(!Array.isArray(body.stops), "不該回一個看起來正常的空 stops 陣列");
  });

  test("search：所有城市都失敗時回 502", async () => {
    const { worker } = await fresh();
    failPatterns = ["/Bus/Stop/"];

    const res = await worker.fetch(req("/commuter-api/search?q=中山"), env());
    assert.equal(res.status, 502);
  });

  test("附近真的沒站牌（上游正常）仍然回 200 加空陣列", async () => {
    const { worker } = await fresh();
    // 上游都正常，只是半徑內沒東西。
    // 座標仍在北北桃 bbox（citiesNear 會回三個城市），但離假站牌 TPE1
    // (25.05, 121.52) 有數十公里，500m 內不會有任何結果。
    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.30&lon=121.90"), env());
    const body = await res.json();

    assert.equal(res.status, 200, "沒站牌不是錯誤");
    assert.deepEqual(body.stops, []);
    assert.equal(body.partial, undefined, "全部正常時不該有 partial 欄位");
  });
});

describe("部分失敗 → 回資料但要講清楚", () => {
  beforeEach(installFakeFetch);

  test("★ 部分城市的站點抓不到：回應要帶 partial.failedCities", async () => {
    const { worker } = await fresh();
    failPatterns = ["/Bus/Stop/City/Taoyuan"]; // 北北桃只掛桃園

    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env());
    const body = await res.json();

    assert.equal(res.status, 200, "還有其他城市成功，不該整個失敗");
    assert.ok(body.partial, "要有 partial 欄位");
    assert.deepEqual(body.partial.failedCities, ["Taoyuan"]);
  });

  test("★ 路線索引抓不到：站牌在但 routes 空，要標成 degradedCities", async () => {
    const { worker } = await fresh();
    // 這正是 2026-08-20 線上看到的症狀：20 筆站牌、routes 全空
    failPatterns = ["/Bus/StopOfRoute/"];

    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env());
    const body = await res.json();

    assert.equal(res.status, 200, "站牌拿得到，不該回 502");
    assert.ok(body.stops.length > 0, "站牌應該還在");
    assert.ok(body.partial, "routes 空掉一定要有 partial 欄位，否則跟「這站沒公車」分不出來");
    assert.ok(
      body.partial.degradedCities.includes("Taipei"),
      `Taipei 應該被標成 degraded，實際 ${JSON.stringify(body.partial)}`,
    );
  });

  test("全部正常時不會有 partial 欄位（向後相容）", async () => {
    const { worker } = await fresh();
    const res = await worker.fetch(req("/commuter-api/nearby?lat=25.05&lon=121.52"), env());
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.partial, undefined);
  });
});

describe("/health 不能說謊", () => {
  beforeEach(installFakeFetch);

  test("★ 憑證設了但換 token 失敗 → 503 且明說 auth failed", async () => {
    const { worker } = await fresh();
    tokenFails = "invalid";

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(res.status, 503, `憑證錯要回 503，實際 ${res.status}`);
    assert.equal(body.ok, false);
    assert.equal(body.tdx.auth, "failed");
    assert.ok(body.tdx.error, "要帶上游的錯誤訊息，否則還是查不出原因");
  });

  test("★ 改動前的行為對照：憑證錯時舊版仍回 source: tdx 說一切正常", async () => {
    // 2026-08-20 就是被這個騙的 —— /health 說 tdx 沒問題，
    // 實際上線上一路 invalid_client，最後只能靠 wrangler tail 找到真相。
    const { worker } = await fresh();
    tokenFails = "invalid";

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.notEqual(body.ok, true, "憑證錯的時候不可以說 ok");
  });

  test("★ token endpoint 被 429：不能說憑證壞掉，要說沒驗證成功", async () => {
    // 2026-08-21 線上實際遇到：憑證是好的，但 token endpoint 撞到 429，
    // 第一版把它寫成 auth: "failed"，等於指控一個沒問題的憑證。
    // 「把人導向錯誤方向的訊息」跟說謊沒有兩樣。
    const { worker } = await fresh();
    tokenFails = "ratelimited";

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(res.status, 503, "服務確實不可用，回 503 沒問題");
    assert.equal(
      body.tdx.auth,
      "unverified",
      `限流時 auth 要是 unverified 而不是 failed，實際 ${JSON.stringify(body.tdx)}`,
    );
    assert.equal(body.tdx.reason, "rate_limited");
    assert.notEqual(body.tdx.auth, "failed", "絕不能指控一個沒被驗證過的憑證");

    // 2026-11-15 補：這段文案原本寫「憑證本身可能是好的」，而線上實測推翻了它 ——
    // 金鑰因**點數用盡被停權**期間，token endpoint 連續 12 小時每小時都回 429
    // （前一天同一個狀態回的是 400 unauthorized_client）。
    // 所以「持續的 429」與「瞬時的每分鐘限流」在單一回應裡分不出來，而兩者的
    // 處置完全不同：一個等幾十秒，一個要等月初重置或升級方案。
    //
    // 這條是補反證抓到的洞：把文案改回舊版時 113 條測試全綠 —— 真正會誤導人的
    // 那段字沒有任何測試守著。
    assert.match(
      body.tdx.note,
      /點數/,
      `429 的訊息要點出「點數用盡停權也會回 429」這個可能，實際：${body.tdx.note}`,
    );
    assert.doesNotMatch(
      body.tdx.note,
      /憑證本身可能是好的/,
      "不能把「憑證沒問題、等一下就好」當成唯一的故事講死",
    );
  });

  test("★ unauthorized_client（停權或 secret 錯）→ 503，auth: rejected，兩種可能都要講", async () => {
    // 2026-08-25：基礎會員每月 3 點虛擬點數用盡、金鑰被停權。實測 token endpoint
    // 回 400 unauthorized_client，跟「secret 打錯」的回應一字不差，分不出來。
    // 健康檢查要誠實地把兩種可能都說出來，而不是像舊版誤報成憑證壞掉 ——
    // 那會害人去重貼 secret，實際上該做的是等月初重置或升級方案。
    const { worker } = await fresh();
    tokenFails = "rejected";

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(res.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.tdx.auth, "rejected", `應為 rejected，實際 ${JSON.stringify(body.tdx)}`);
    assert.equal(body.tdx.reason, "credentials_rejected");
    assert.notEqual(body.tdx.auth, "failed", "停權不能被誤報成憑證壞掉");
    assert.match(body.tdx.note, /點數/, "訊息要點出「月點數用盡停權」這個可能");
    assert.match(body.tdx.note, /secret/, "訊息也要保留「secret 設錯」這個可能");
    assert.ok(body.tdx.error, "要帶原始錯誤訊息");
  });

  test("憑證正常 → 200 且 auth ok", async () => {
    const { worker } = await fresh();

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.tdx.auth, "ok");
  });

  test("沒設憑證（mock 模式）→ 200，這是刻意的 fallback 不是故障", async () => {
    const { worker } = await fresh();

    const res = await worker.fetch(req("/commuter-api/health"), mockEnv());
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.source, "mock");
    assert.equal(body.tdx.configured, false);
  });

  test("★ 沒有額度資料時回 known:false，不回 null", async () => {
    // `null` 含糊：可能被讀成「沒有限制」而不是「還沒有資料」。
    // 這個專案已經被含糊的值坑過好幾次（`1` 被讀成「有東西只是不多」、
    // 「還在跑」跟「卡住了」的輸出長得一樣），不要再製造一個。
    const { worker } = await fresh();

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.notEqual(body.rateLimit, null, "不可以回 null");
    assert.equal(body.rateLimit.known, false, "冷 isolate 應該明講 known:false");
    assert.ok(body.rateLimit.note, "要有一句話說明為什麼沒有資料");
  });

  test("有額度資料時回 known:true 與實際數字", async () => {
    const { client, worker } = await fresh();
    // 先打一發 API（不是 token），讓 recordRateLimit 記下狀態
    globalThis.fetch = (function (orig) {
      return async (url, init) => {
        const res = await orig(url, init);
        if (!String(url).includes("/token")) {
          return new Response(await res.text(), {
            status: res.status,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-remaining-minute": "4",
              "ratelimit-reset": "30",
            },
          });
        }
        return res;
      };
    })(globalThis.fetch);

    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?seed=9", 86400);

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(body.rateLimit.known, true);
    assert.equal(body.rateLimit.remaining, 4);
    assert.ok(typeof body.rateLimit.resetInSec === "number");
  });

  test("健康時會曝露 rate limit 餘額，方便線上排查 429", async () => {
    const { client, worker } = await fresh();
    // 先打一發讓 rate limit 狀態被記錄
    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?seed=1", 86400).catch(() => {});

    const res = await worker.fetch(req("/commuter-api/health"), env());
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.ok("rateLimit" in body, "健康檢查一定要帶 rateLimit 欄位");
    assert.ok(typeof body.rateLimit === "object" && body.rateLimit !== null);
  });
});

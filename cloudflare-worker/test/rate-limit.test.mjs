/**
 * Rate limit 行為測試。
 *
 * 背景：TDX 個人會員的真實限制是**每分鐘 5 次**（2026-08-20 實測 header
 * `x-ratelimit-limit-minute: 5`），不是專案原本註解寫的「每小時 50 次」。
 * 2026-08-20 第一次線上 cron 就是因為每個城市併發 3 個 request 而全面 429。
 *
 * 這裡守三件事：
 *   1. 預熱一定是循序，不是併發
 *   2. 額度快用完時預熱會讓路給使用者
 *   3. 預熱撞到 429 會等視窗重置重試，使用者請求則快速失敗不卡住
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

let calls = [];
let inFlight = 0;
let maxInFlight = 0;
/** 每次回應要宣告的剩餘額度；設 null 代表不回 rate limit header */
let remainingHeader = 4;
/** 要讓哪些 path 回 429（一次性，用完就移除） */
let force429 = [];
let resetSeconds = 1;

function installFakeFetch() {
  calls = [];
  inFlight = 0;
  maxInFlight = 0;
  remainingHeader = 4;
  force429 = [];
  resetSeconds = 1;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }

    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push(u);
    // 讓併發真的有機會重疊
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;

    const headers = { "content-type": "application/json" };
    if (remainingHeader !== null) {
      headers["x-ratelimit-remaining-minute"] = String(remainingHeader);
      headers["ratelimit-reset"] = String(resetSeconds);
    }

    const idx = force429.findIndex((p) => u.includes(p));
    if (idx >= 0) {
      force429.splice(idx, 1);
      return new Response('{"message":"API rate limit exceeded"}', { status: 429, headers });
    }

    return new Response(JSON.stringify([]), { headers });
  };
}

const env = () => ({
  TDX_CLIENT_ID: "id",
  TDX_CLIENT_SECRET: "secret",
  ALLOWED_ORIGINS: "*",
});

async function fresh() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  const endpoints = await import("../dist/tdx-endpoints.js");
  return { client, endpoints };
}

describe("rate limit header 追蹤", () => {
  beforeEach(() => installFakeFetch());

  test("從 response header 記下剩餘額度", async () => {
    const { client } = await fresh();
    remainingHeader = 2;

    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?x=1", 86400);
    const state = client.getRateLimitState();

    assert.ok(state, "應該有記錄到狀態");
    assert.equal(state.remaining, 2);
    assert.ok(state.resetAtMs > Date.now(), "重置時間應該在未來");
  });

  test("沒有 rate limit header 時不會亂記", async () => {
    const { client } = await fresh();
    remainingHeader = null;

    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?x=2", 86400);
    assert.equal(client.getRateLimitState(), null);
  });
});

describe("預熱不能併發", () => {
  beforeEach(() => installFakeFetch());

  test("★ warmCityStatic 的 3 個 request 是循序的", async () => {
    const { endpoints } = await fresh();
    remainingHeader = 5; // 額度充足，不會觸發等待

    const r = await endpoints.warmCityStatic(env(), "Taipei");

    assert.equal(r.ok, true);
    assert.equal(calls.length, 3);
    assert.equal(
      maxInFlight,
      1,
      `同時最多只能有 1 個 request 在飛，實際 ${maxInFlight}。` +
        "併發是 2026-08-20 線上 cron 全面 429 的直接原因。",
    );
  });
});

describe("預熱讓路給使用者", () => {
  beforeEach(() => installFakeFetch());

  test("★ 額度剩太少時，預熱會等到視窗重置", async () => {
    const { client, endpoints } = await fresh();
    // 先打一發把「只剩 1 次」的狀態記進去
    remainingHeader = 1;
    resetSeconds = 1;
    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?seed=1", 86400);
    assert.equal(client.getRateLimitState().remaining, 1);

    remainingHeader = 5; // 重置後恢復
    const t0 = Date.now();
    await endpoints.warmCityStatic(env(), "Taipei");
    const elapsed = Date.now() - t0;

    assert.ok(
      elapsed >= 1000,
      `應該要等視窗重置（約 ${resetSeconds}s），實際只花了 ${elapsed}ms`,
    );
  });

  test("額度充足時不會白等", async () => {
    const { client, endpoints } = await fresh();
    remainingHeader = 5;
    resetSeconds = 30;
    await client.tdxFetchCached(env(), "/v2/Bus/Stop/City/Taipei?seed=2", 86400);

    const t0 = Date.now();
    await endpoints.warmCityStatic(env(), "Taipei");
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `額度夠就不該等，實際花了 ${elapsed}ms`);
  });
});

describe("429 處理", () => {
  beforeEach(() => installFakeFetch());

  test("★ 預熱撞到 429 會等視窗重置後重試", async () => {
    const { endpoints } = await fresh();
    remainingHeader = 5;
    resetSeconds = 1;
    force429 = ["/v2/Bus/Stop/City/Taipei"]; // 第一發 429，重試就會過

    const t0 = Date.now();
    const r = await endpoints.warmCityStatic(env(), "Taipei");
    const elapsed = Date.now() - t0;

    assert.equal(r.ok, true, `重試後應該成功，實際錯誤：${r.error}`);
    assert.ok(elapsed >= 1000, "應該等過視窗才重試");
    assert.equal(calls.length, 4, "站點那支打了 2 次（429 + 重試），另兩支各 1 次");
  });

  test("使用者請求撞到 429 不重試，直接失敗（不能讓人乾等）", async () => {
    const { client } = await fresh();
    remainingHeader = 5;
    resetSeconds = 30;
    force429 = ["/v2/Bus/EstimatedTimeOfArrival"];

    const t0 = Date.now();
    await assert.rejects(
      () => client.tdxFetchCached(env(), "/v2/Bus/EstimatedTimeOfArrival/City/Taipei?x=1", 20),
      /429/,
    );
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `使用者請求不該卡在重試等待，實際 ${elapsed}ms`);
  });
});

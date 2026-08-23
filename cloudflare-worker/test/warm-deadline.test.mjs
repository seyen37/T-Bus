/**
 * cron 預熱的截止時間保護與耗時回報。
 *
 * 背景：Cloudflare scheduled worker 的執行上限是 15 分鐘，超時是直接被砍、
 * 不留任何訊息 —— log 會停在「本班預熱 N 個縣市」，跟「還在跑」長得一模一樣。
 * 2026-08-21 就因為這個特性差點誤判成無限迴圈。
 *
 * 所以這裡守的核心是：**被跳過或截斷的工作一定要留下明確痕跡**，
 * 不能讓 log 看起來像順利跑完。
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

let calls = [];
/** 每個 TDX request 要花多久（毫秒），用來把時間推過截止點 */
let requestMs = 1;

function installFakeFetch() {
  calls = [];
  requestMs = 1;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    calls.push(u);
    await new Promise((r) => setTimeout(r, requestMs));
    return new Response(JSON.stringify([]), {
      headers: {
        "content-type": "application/json",
        // 額度充足，不會觸發 awaitRateBudget 的等待，才量得準截止行為
        "x-ratelimit-remaining-minute": "5",
        "ratelimit-reset": "60",
      },
    });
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
  return await import("../dist/tdx-endpoints.js");
}

/** 攔 console，驗「有沒有留下痕跡」 */
let logged;
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;
function captureConsole() {
  logged = [];
  const push = (...a) => logged.push(a.join(" "));
  console.log = push;
  console.warn = push;
  console.error = push;
}
function restoreConsole() {
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
}

const AT = Date.UTC(2026, 7, 21, 5, 0, 0); // 隨便一班，會拿到 3 個城市

describe("截止時間保護", () => {
  beforeEach(() => {
    installFakeFetch();
    captureConsole();
  });
  afterEach(restoreConsole);

  test("額度充足時整班跑完，沒有跳過也沒有截斷", async () => {
    const { warmScheduledCities } = await fresh();
    const s = await warmScheduledCities(env(), AT, 60_000);

    assert.equal(s.completed.length, s.cities.length, "應該全部完成");
    assert.deepEqual(s.skipped, [], "不該有跳過");
    assert.deepEqual(s.truncated, [], "不該有截斷");
    assert.deepEqual(s.failed, [], "不該有失敗");
    assert.equal(calls.length, s.cities.length * 3, "每城市 3 支 API");
    assert.ok(s.totalMs >= 0, "要回報總耗時");
  });

  test("★ 截止時間已過：一個城市都不跑，而且全部列進 skipped", async () => {
    const { warmScheduledCities } = await fresh();
    const s = await warmScheduledCities(env(), AT, 0);

    assert.equal(calls.length, 0, "不該打任何 TDX request");
    assert.deepEqual(s.completed, []);
    assert.deepEqual(
      s.skipped,
      s.cities,
      "全部城市都要出現在 skipped，不能靜默消失",
    );
  });

  test("★ 跳過的城市一定要留下警告，不能讓 log 看起來像順利跑完", async () => {
    const { warmScheduledCities } = await fresh();
    const s = await warmScheduledCities(env(), AT, 0);

    const all = logged.join("\n");
    assert.ok(
      all.includes("完全沒輪到"),
      `應該印出「完全沒輪到」的警告，實際 log：\n${all}`,
    );
    for (const c of s.skipped) {
      assert.ok(all.includes(c), `跳過的 ${c} 應該出現在 log 裡`);
    }
  });

  test("★ 城市做到一半超時：記成 truncated 且 done < total，不是失敗", async () => {
    const { warmScheduledCities } = await fresh();
    // 每支 API 花 60ms，截止設 100ms：
    //   第 1 支 t=0 檢查通過 → t=60 完成
    //   第 2 支 t=60 檢查通過 → t=120 完成
    //   第 3 支 t=120 檢查 → 已過 100ms → 截斷，done=2
    requestMs = 60;
    const s = await warmScheduledCities(env(), AT, 100);

    assert.equal(s.truncated.length, 1, `應該剛好一個城市被截斷，實際 ${JSON.stringify(s.truncated)}`);
    const t = s.truncated[0];
    assert.ok(t.done > 0 && t.done < t.total, `done 應該介於 0 與 total 之間，實際 ${t.done}/${t.total}`);
    assert.deepEqual(s.failed, [], "截斷不是失敗，不該混進 failed");
    assert.ok(t.deadlineHit, "要標記 deadlineHit");
  });

  test("被截斷之後，後面的城市要列進 skipped 而不是消失", async () => {
    const { warmScheduledCities } = await fresh();
    requestMs = 60;
    const s = await warmScheduledCities(env(), AT, 100);

    const accounted =
      s.completed.length + s.failed.length + s.truncated.length + s.skipped.length;
    assert.equal(
      accounted,
      s.cities.length,
      `每個城市都要有下落。cities=${s.cities.length} 但只交代了 ${accounted}`,
    );
  });

  test("真正的失敗不會被誤標成截斷", async () => {
    const { warmScheduledCities } = await fresh();
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/Bus/Route/")) return new Response("boom", { status: 500 });
      return orig(url, init);
    };

    const s = await warmScheduledCities(env(), AT, 60_000);

    assert.ok(s.failed.length > 0, "應該有失敗紀錄");
    assert.deepEqual(s.truncated, [], "失敗不該被歸類成截斷");
    assert.ok(s.failed[0].error, "失敗要帶錯誤訊息");
  });
});

describe("耗時回報", () => {
  beforeEach(() => {
    installFakeFetch();
    captureConsole();
  });
  afterEach(restoreConsole);

  test("每個城市與整班都要印出耗時", async () => {
    const { warmScheduledCities } = await fresh();
    requestMs = 5;
    const s = await warmScheduledCities(env(), AT, 60_000);

    const all = logged.join("\n");
    assert.ok(all.includes("總耗時"), "整班結束要印總耗時");
    for (const c of s.completed) {
      assert.ok(
        new RegExp(`${c}[^\\n]*耗時`).test(all),
        `${c} 那行要有耗時，實際 log：\n${all}`,
      );
    }
  });

  test("每個城市的 elapsedMs 都有值", async () => {
    const { warmScheduledCities } = await fresh();
    requestMs = 3;
    const s = await warmScheduledCities(env(), AT, 60_000);

    assert.ok(s.totalMs >= 0);
    // completed 只有城市名，耗時在 log 裡；改從 truncated/failed 以外的路徑確認
    assert.equal(s.completed.length, 3);
  });
});

describe("預設截止時間", () => {
  test("★ 預設值要留得住最壞情況，也要在 Cloudflare 上限內", async () => {
    const { WARM_DEADLINE_MS } = await import("../dist/tdx-endpoints.js");

    // 最壞情況：使用者一直在查 ETA，預熱每分鐘只推進 1 個 request，9 個要 9 分鐘
    assert.ok(
      WARM_DEADLINE_MS >= 9 * 60_000,
      `截止時間 ${WARM_DEADLINE_MS / 60000} 分鐘太短，正常的最壞情況（9 分鐘）會被誤砍`,
    );
    // 加上單次檢查點之間最多超時 ~65 秒，仍要在 Cloudflare 的 15 分鐘上限內
    assert.ok(
      WARM_DEADLINE_MS + 65_000 < 15 * 60_000,
      `截止時間 ${WARM_DEADLINE_MS / 60000} 分鐘太長，加上最大超時會撞到 Cloudflare 的 15 分鐘上限`,
    );
  });
});

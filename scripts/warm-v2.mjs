#!/usr/bin/env node
/**
 * warm-v2.mjs — 量線上 `/search` 的耗時與資料完整度
 *
 * ⚠️ 這支的用途在 2026-08-21 變過一次。原本是「反覆打到 partial 消失為止」的
 * 補洞腳本，因為當時使用者路徑會分頁，冷快取要 10 到 20 個 TDX request，
 * 一次打不完。實測結果是 **106 秒、HTTP 502、六都全滅** —— 那個設計本身就錯了
 * （見 ADR-023），已經改成「使用者路徑只抓第一頁，完整性交給 cron」。
 *
 * 所以現在不需要補洞了：一次請求就會把六都的第一頁都填進 KV。
 * 這支剩下的工作是**回報**，不是修復：
 *   - 冷 / 熱兩次的耗時（跟改動前的 1872ms 基準線對照）
 *   - `failedCities`（真的抓不到，**不該有**）
 *   - `truncatedCities`（只有第一頁，**在 cron 補完前是正常的**）
 *
 * 用法（專案根目錄）：
 *   node scripts/warm-v2.mjs
 *   node scripts/warm-v2.mjs https://其他.workers.dev
 */

const BASE = process.argv[2] ?? "https://commuter-api.baoclaw-seyen37.workers.dev";
/** 兩次量測之間隔多久。TDX 視窗 60 秒，多留 10 秒。 */
const GAP_MS = 70_000;
const QUERY = "車站";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(label) {
  const t0 = Date.now();
  let res, body;
  try {
    res = await fetch(`${BASE}/commuter-api/search?q=${encodeURIComponent(QUERY)}`, {
      signal: AbortSignal.timeout(120_000),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    console.log(`${label}  ❌ 請求本身失敗：${e.message}`);
    return null;
  }
  const ms = Date.now() - t0;
  const p = body?.partial ?? {};
  const failed = p.failedCities ?? [];
  const truncated = p.truncatedCities ?? [];
  const degraded = p.degradedCities ?? [];

  console.log(
    `${label}  HTTP ${res.status}  **${ms}ms**  站牌 ${body?.stops?.length ?? 0} 筆`,
  );
  console.log(`    失敗（不該有）  ：${failed.length ? failed.join(", ") : "無"}`);
  console.log(`    只有第一頁      ：${truncated.length ? truncated.join(", ") : "無"}`);
  console.log(`    路線/ETA 缺     ：${degraded.length ? degraded.join(", ") : "無"}`);
  return { ms, status: res.status, failed, truncated };
}

(async () => {
  console.log(`目標：${BASE}\n`);

  const cold = await probe("第 1 次（可能是冷 isolate）");
  console.log(`\n（等 ${GAP_MS / 1000} 秒讓 TDX 額度視窗重置）\n`);
  await sleep(GAP_MS);
  const warm = await probe("第 2 次（KV 應該已經熱了）");

  console.log("\n─────────────");
  if (!cold || !warm) {
    console.log("有一次請求整個失敗，先去看 wrangler tail。");
    return;
  }
  console.log(`對照組：改動前的冷 isolate 查詢是 1872ms，而且資料只有三分之一。`);
  console.log(`這次：冷 ${cold.ms}ms → 熱 ${warm.ms}ms`);

  if (warm.failed.length > 0) {
    console.log(`\n❌ 第 2 次仍有城市完全抓不到：${warm.failed.join(", ")}`);
    console.log("   熱過一輪還失敗就不是額度問題，去看 wrangler tail。");
  } else if (warm.truncated.length > 0) {
    console.log(`\n⚠️ 這些城市還只有第一頁：${warm.truncated.join(", ")}`);
    console.log("   **這是預期的**，cron 會在當天補成完整版（台北約 UTC 11:00 那班）。");
    console.log("   補完之後再跑一次這支，「只有第一頁」那行應該變成「無」。");
  } else {
    console.log("\n✅ 六都都是完整資料，沒有任何降級。");
  }
})();

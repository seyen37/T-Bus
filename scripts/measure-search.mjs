#!/usr/bin/env node
/**
 * measure-search.mjs — 把 `/search` 的耗時拆開，分辨「冷 isolate」與「結構性慢」
 *
 * 起因（2026-08-21）：升 v2 之後熱的 `/search` 量到 6944ms，對比改動前的
 * 1872ms 慢了 3.7 倍。但那一次的回應同時說「路線/ETA 缺：Taipei」，
 * 代表那 6.9 秒裡混著 TDX 網路時間，**不是純粹的 KV 讀取成本**。
 * 混在一起的數字沒辦法下結論。
 *
 * 這支連打 4 次、間隔 3 秒，用來分離三個變因：
 *
 *   - 第 1 次：可能冷 isolate（要從 KV 搬資料）+ 可能有 TDX 呼叫
 *   - 第 2 到 4 次：同一個 isolate 的機率高，記憶體快取應該命中
 *
 * 怎麼讀結果：
 *   - 後三次掉到數百毫秒 → 成本在「冷 isolate 從 KV 搬資料」，屬於已知的
 *     待辦（站名索引預建），不是這次改動造成的
 *   - 後三次仍是好幾秒 → 這是結構性的，跟 isolate 冷熱無關，要繼續查
 *   - 每次的 partial 內容不同 → 快取還在被 cron 填，數字還不穩定
 *
 * ⚠️ 間隔 3 秒是刻意的：ETA 的 TTL 是 20 秒，連打不會多產生 TDX 呼叫，
 *    所以這 4 發幾乎不吃額度。IP 限流是 60 次/60 秒，也還遠得很。
 *
 * 用法（專案根目錄）：node scripts/measure-search.mjs
 */

const BASE = process.argv[2] ?? "https://commuter-api.baoclaw-seyen37.workers.dev";
const ROUNDS = 4;
const GAP_MS = 3_000;
const QUERY = "車站";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = (a) => (a?.length ? a.join(",") : "無");

(async () => {
  console.log(`目標：${BASE}\n`);
  const times = [];

  for (let i = 1; i <= ROUNDS; i++) {
    const t0 = Date.now();
    let res, body;
    try {
      res = await fetch(`${BASE}/commuter-api/search?q=${encodeURIComponent(QUERY)}`, {
        signal: AbortSignal.timeout(150_000),
      });
      body = await res.json().catch(() => ({}));
    } catch (e) {
      console.log(`第 ${i} 次  ❌ ${e.message}`);
      continue;
    }
    const ms = Date.now() - t0;
    times.push(ms);
    const p = body?.partial ?? {};
    console.log(
      `第 ${i} 次  HTTP ${res.status}  ${String(ms).padStart(6)}ms  ` +
        `站牌 ${body?.stops?.length ?? 0}  ` +
        `失敗:${list(p.failedCities)}  只有第一頁:${list(p.truncatedCities)}  ` +
        `路線/ETA缺:${list(p.degradedCities)}`,
    );
    if (i < ROUNDS) await sleep(GAP_MS);
  }

  if (times.length < 2) return;
  const rest = times.slice(1);
  const best = Math.min(...rest);
  console.log("\n─────────────");
  console.log(`第 1 次 ${times[0]}ms，後續最快 ${best}ms`);
  if (best < 1000) {
    console.log("→ 成本在「冷 isolate 從 KV 搬資料」。這是已知待辦（站名索引預建），");
    console.log("  不是這次改動造成的。熱路徑本身是健康的。");
  } else {
    console.log("→ 連記憶體快取都命中還要好幾秒，這是結構性的，跟 isolate 冷熱無關。");
    console.log("  下一步要看 wrangler tail，確認那幾秒到底花在哪。");
  }
})();

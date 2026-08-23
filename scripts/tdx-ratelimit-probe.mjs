#!/usr/bin/env node
/**
 * tdx-ratelimit-probe.mjs — 量測 TDX 個人會員的真實 rate limit
 *
 * 為什麼需要：2026-08-20 cron 預熱撞到 429，但我們其實不知道限制是
 *   (A) 全域每小時 N 次，還是
 *   (B) 短時間窗的 burst 限制
 * 兩者的因應設計完全不同，不量就是在猜。
 *
 * 用法（專案根目錄）：
 *   node scripts/tdx-ratelimit-probe.mjs
 *
 * 三個階段，由輕到重：
 *   A. 打 1 次，把所有 response header 印出來 —— 如果 TDX 有回 X-RateLimit-*
 *      之類的欄位，看完就有答案，後面兩階段可以直接跳過
 *   B. 以固定間隔循序打 N 次 —— 測「慢慢打會不會爆」
 *   C. 一次併發打 M 次 —— 測「短時間 burst 會不會爆」
 *
 * 每個 request 都用 $top=1&$select=StopUID，回應只有幾十 bytes，
 * 不會浪費頻寬。rate limit 是按次數算的，小 payload 一樣計次。
 *
 * credentials 從 cloudflare-worker/.dev.vars 讀，不會印出來。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "spike-out");

// 可用 TDX_BASE 覆寫（僅供本機 mock 測試；正常執行不要設）
const BASE = process.env.TDX_BASE ?? "https://tdx.transportdata.tw";
const TOKEN_URL = `${BASE}/auth/realms/TDXConnect/protocol/openid-connect/token`;
/** 極小的 payload，只為了計次 */
const PROBE_URL = `${BASE}/api/basic/v2/Bus/Stop/City/Taipei?$top=1&$select=StopUID&$format=JSON`;

// 可用環境變數調整，預設值刻意保守
const PACED_COUNT = Number(process.env.PACED_COUNT ?? 10);
const PACED_INTERVAL_MS = Number(process.env.PACED_INTERVAL_MS ?? 1000);
const BURST_COUNT = Number(process.env.BURST_COUNT ?? 6);

const log = [];
function say(line = "") {
  console.log(line);
  log.push(line);
}

function loadCreds() {
  const p = join(ROOT, "cloudflare-worker", ".dev.vars");
  if (!existsSync(p)) throw new Error(`找不到 ${p}`);
  const env = {};
  for (const raw of readFileSync(p, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    env[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
  if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
    throw new Error(".dev.vars 缺 TDX_CLIENT_ID / TDX_CLIENT_SECRET");
  }
  return env;
}

async function getToken({ TDX_CLIENT_ID, TDX_CLIENT_SECRET }) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: TDX_CLIENT_ID,
      client_secret: TDX_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error(`token failed: HTTP ${res.status}`);
  return (await res.json()).access_token;
}

async function probe(token) {
  const t0 = Date.now();
  const res = await fetch(PROBE_URL, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  // 一定要把 body 讀完，否則連線不會釋放
  await res.text().catch(() => "");
  return { status: res.status, ms: Date.now() - t0, headers: res.headers };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── A. header 偵察 ───────────────────────────────────────
async function phaseA(token) {
  say("## A. Response header 偵察\n");
  const r = await probe(token);
  say(`- HTTP status: \`${r.status}\``);
  say(`- 耗時: ${r.ms} ms`);
  say("");
  say("完整 response header：");
  say("");
  say("```");
  const interesting = [];
  for (const [k, v] of [...r.headers].sort()) {
    say(`${k}: ${v}`);
    if (/rate|limit|quota|retry|remain|reset/i.test(k)) interesting.push(`${k}: ${v}`);
  }
  say("```");
  say("");
  if (interesting.length > 0) {
    say("**找到 rate limit 相關 header：**");
    say("");
    for (const line of interesting) say(`- \`${line}\``);
    say("");
    say("> 有這些欄位的話，後面兩階段的結果只是佐證，以 header 為準。");
  } else {
    say("> ⚠️ 沒有任何 rate limit 相關 header，只能靠實測推斷。");
  }
  say("");
  return r.status;
}

// ── B. 定速循序 ──────────────────────────────────────────
async function phaseB(token) {
  say(`## B. 定速循序：每 ${PACED_INTERVAL_MS} ms 打 1 次，共 ${PACED_COUNT} 次\n`);
  const t0 = Date.now();
  let ok = 0;
  let first429 = -1;
  for (let i = 0; i < PACED_COUNT; i++) {
    const r = await probe(token);
    if (r.status === 200) ok++;
    else if (r.status === 429 && first429 < 0) first429 = i + 1;
    say(`- #${String(i + 1).padStart(2)} → \`${r.status}\`  (${r.ms} ms, 累計 ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    if (r.status === 429) break;
    if (i < PACED_COUNT - 1) await sleep(PACED_INTERVAL_MS);
  }
  say("");
  say(`- 成功 **${ok}/${PACED_COUNT}**${first429 > 0 ? `，第 **${first429}** 次開始 429` : "，全部通過"}`);
  say("");
  return { ok, first429 };
}

// ── C. 併發 burst ────────────────────────────────────────
async function phaseC(token) {
  say(`## C. 併發 burst：同時打 ${BURST_COUNT} 次\n`);
  const results = await Promise.all(
    Array.from({ length: BURST_COUNT }, () => probe(token)),
  );
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  for (const [status, n] of Object.entries(counts)) {
    say(`- \`${status}\` × ${n}`);
  }
  say("");
  return counts;
}

// ── main ─────────────────────────────────────────────────
(async () => {
  mkdirSync(OUT, { recursive: true });
  say("# TDX rate limit 量測");
  say("");
  say(`執行時間: ${new Date().toISOString()}`);
  say(`探測端點: \`/v2/Bus/Stop/City/Taipei?$top=1&$select=StopUID\`（回應僅數十 bytes）`);
  say("");

  try {
    const token = await getToken(loadCreds());
    say("- token 取得成功\n");

    const aStatus = await phaseA(token);
    if (aStatus === 429) {
      say("> ⚠️ **第一發就 429，代表額度目前仍在耗盡狀態。**");
      say("> 等一段時間（先試 15 分鐘，再試 1 小時）重跑，才量得到有意義的數字。");
      say("> 順帶一提：這本身就是線索 —— 如果等 15 分鐘就恢復，比較像短時間窗；");
      say("> 要等滿 1 小時才恢復，就比較像 hourly quota。");
    } else {
      const b = await phaseB(token);
      if (b.first429 < 0) {
        await phaseC(token);
      } else {
        say("> 定速就已經 429，跳過併發測試（再打只是浪費額度）。");
        say("");
      }
    }
  } catch (e) {
    say("");
    say(`❌ 中斷：${e.message}`);
  }

  say("");
  say("---");
  say("");
  say("## 怎麼判讀");
  say("");
  say("| 觀察 | 推論 | 對 cron 的意義 |");
  say("|------|------|----------------|");
  say("| A 有 `X-RateLimit-*` header | 直接看數字 | 照數字設計 |");
  say("| B 全過、C 大量 429 | **burst 限制** | 循序 + 間隔就能解，城市數不用砍太多 |");
  say("| B 打幾次就 429 | **總量 quota 很緊** | 要大幅減少每班城市數，並拉長 TTL |");
  say("| A 就 429 | 額度還沒回復 | 等一陣子重跑 |");

  const outPath = join(OUT, "RATELIMIT_PROBE.md");
  writeFileSync(outPath, log.join("\n"), "utf8");
  console.log(`\n─────────────\n結果已寫到 ${outPath}`);
})();

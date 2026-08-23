#!/usr/bin/env node
/**
 * measure-truncation.mjs — 量 `$top=9999` 造成的資料截斷有多嚴重
 *
 * 起因：2026-08-21 發現 `/v2/Bus/Stop/City/Taipei?$top=9999` 剛好回 9,999 筆。
 * 用 `$skip` 探測證實台北有 25,000 到 30,000 個站牌，**我們只看到約三分之一**，
 * 而且從專案第一天就是這樣，沒有任何錯誤訊息。
 *
 * 這個腳本回答三個問題：
 *   1. 各縣市真實站牌數是多少
 *   2. StopOfRoute 與 Route 有沒有也被截斷
 *   3. 「精簡索引」的真實大小 —— 決定一支 KV key 裝不裝得下
 *
 * 第 1 與第 3 同一趟拿到：用 $select 只抓索引需要的欄位，分頁掃完就同時
 * 得到筆數與精簡後的體積。
 *
 * ⚠️ TDX 每分鐘只有 5 次額度，所以每個 request 之間刻意間隔 13 秒
 * （約 4.6/分鐘）。取樣三個縣市大約要跑 3 到 5 分鐘，請讓它跑完。
 *
 * 用法（專案根目錄）：
 *   node scripts/measure-truncation.mjs
 *
 * credentials 從 cloudflare-worker/.dev.vars 讀，不會印出來。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "spike-out");
const BASE = "https://tdx.transportdata.tw";
const TOKEN_URL = `${BASE}/auth/realms/TDXConnect/protocol/openid-connect/token`;
const API = `${BASE}/api/basic`;

/** 每個 request 之間等多久。TDX 是每分鐘 5 次，13 秒約等於 4.6/分鐘。 */
const PACE_MS = 13_000;
/** 每頁抓多少。TDX 對 $top 有上限，10000 是安全值。 */
const PAGE = 10_000;

/**
 * 取樣三個縣市：最大、中等、最小。
 * 全部 17 個縣市都掃要上百個 request、二十幾分鐘，不值得。
 * 這三個足以推算全國量級。
 */
const SAMPLE_CITIES = ["Taipei", "Taichung", "HualienCounty"];

/** 索引真正需要的欄位 —— 其餘全部不要 */
const INDEX_FIELDS = "StopUID,StopName,StopPosition,StopAddress,Bearing,City,LocationCityCode";

const log = [];
function say(line = "") {
  console.log(line);
  log.push(line);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(2);
const bytesOf = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8");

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

let reqCount = 0;
let lastReqAt = 0;

/** 打一次 TDX，自動配速 */
async function tdx(token, path) {
  const wait = PACE_MS - (Date.now() - lastReqAt);
  if (lastReqAt > 0 && wait > 0) {
    process.stdout.write(`    （配速等待 ${Math.ceil(wait / 1000)}s）\r`);
    await sleep(wait);
  }
  lastReqAt = Date.now();
  reqCount++;

  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  const remaining = res.headers.get("x-ratelimit-remaining-minute");
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} (剩餘額度 ${remaining}) ${txt.slice(0, 120)}`);
  }
  return res.json();
}

/** 把一筆 TDX 站點壓成索引用的精簡陣列 */
function toCompact(s) {
  return [
    s.StopUID,
    s.StopName?.Zh_tw ?? "",
    s.StopName?.En ?? "",
    Math.round((s.StopPosition?.PositionLat ?? 0) * 1e6) / 1e6,
    Math.round((s.StopPosition?.PositionLon ?? 0) * 1e6) / 1e6,
    s.Bearing ?? "",
    s.StopAddress ?? "",
    s.LocationCityCode ?? s.City ?? "",
  ];
}

/** 分頁掃完一個縣市的站點，回傳筆數與各種格式的大小 */
async function scanCity(token, city) {
  say(`### ${city}`);
  say("");

  const all = [];
  let page = 0;
  let selectedBytes = 0;

  for (;;) {
    const path =
      `/v2/Bus/Stop/City/${city}` +
      `?$top=${PAGE}&$skip=${page * PAGE}&$select=${INDEX_FIELDS}&$format=JSON`;
    const rows = await tdx(token, path);
    selectedBytes += bytesOf(rows);
    all.push(...rows);
    say(`- 第 ${page + 1} 頁：${rows.length.toLocaleString()} 筆（累計 ${all.length.toLocaleString()}）`);
    if (rows.length < PAGE) break;
    page++;
    if (page > 10) {
      say("- ⚠️ 超過 10 頁，中止避免無限迴圈");
      break;
    }
  }

  const compact = all.map(toCompact);
  const compactBytes = bytesOf(compact);
  const truncatedAt9999 = all.length > 9999;

  say("");
  say(`- **真實站牌數：${all.length.toLocaleString()}**`);
  say(`- 目前 \`$top=9999\` 拿到：${Math.min(all.length, 9999).toLocaleString()}` +
      (truncatedAt9999
        ? ` → **漏掉 ${(all.length - 9999).toLocaleString()} 筆（${((1 - 9999 / all.length) * 100).toFixed(0)}%）**`
        : "（沒有截斷）"));
  say(`- $select 後的 JSON：${mb(selectedBytes)} MB`);
  say(`- **壓成 array-of-arrays：${mb(compactBytes)} MB**`);
  say(`- 每筆平均：${(compactBytes / all.length).toFixed(0)} bytes`);
  say("");

  return { city, count: all.length, compactBytes, truncatedAt9999 };
}

/** 檢查某個 endpoint 是不是也被 $top=9999 截斷 */
async function checkTruncation(token, label, pathBase) {
  const rows = await tdx(token, `${pathBase}?$top=${PAGE}&$select=RouteUID&$format=JSON`);
  const suspicious = rows.length >= 9999;
  say(`- \`${label}\`：${rows.length.toLocaleString()} 筆` +
      (suspicious ? " → **可能被截斷，要分頁**" : " → 沒有截斷風險"));
  return { label, count: rows.length, suspicious };
}

(async () => {
  mkdirSync(OUT, { recursive: true });
  say("# `$top=9999` 資料截斷影響範圍實測");
  say("");
  say(`執行時間：${new Date().toISOString()}`);
  say(`配速：每 ${PACE_MS / 1000} 秒一個 request（TDX 每分鐘 5 次）`);
  say("");

  try {
    const token = await getToken(loadCreds());
    say("- token 取得成功");
    say("");
    say("## 一、各縣市站牌數與精簡索引大小");
    say("");

    const results = [];
    for (const city of SAMPLE_CITIES) {
      results.push(await scanCity(token, city));
    }

    say("## 二、其他 endpoint 有沒有也被截斷");
    say("");
    await checkTruncation(token, "StopOfRoute/City/Taipei", "/v2/Bus/StopOfRoute/City/Taipei");
    await checkTruncation(token, "Route/City/Taipei", "/v2/Bus/Route/City/Taipei");
    say("");

    say("## 三、推算");
    say("");
    const totalSampled = results.reduce((a, r) => a + r.count, 0);
    const bytesSampled = results.reduce((a, r) => a + r.compactBytes, 0);
    const perStop = bytesSampled / totalSampled;
    say(`- 取樣 ${SAMPLE_CITIES.length} 個縣市共 ${totalSampled.toLocaleString()} 站，` +
        `精簡後每筆平均 **${perStop.toFixed(0)} bytes**`);
    say("");
    say("| 情境 | 站數（估） | 精簡索引大小（估） |");
    say("|------|----------:|------------------:|");
    for (const [label, n] of [
      ["6 直轄市", Math.round(totalSampled / 3 * 6)],
      ["17 縣市（citiesNear 涵蓋）", Math.round(totalSampled / 3 * 17)],
      ["全國（GTFS 實測 162,445）", 162445],
    ]) {
      say(`| ${label} | ${n.toLocaleString()} | ${mb(n * perStop)} MB |`);
    }
    say("");
    say("> 對照：KV 單筆上限 25 MB、Worker 記憶體上限 128 MB。");
    say("> 若「17 縣市」那列超過約 3 MB，一支 key 裝全國就不可行，要改倒排索引或分片。");
    say("");
    say(`共用掉 **${reqCount}** 個 TDX request。`);
  } catch (e) {
    say("");
    say(`❌ 中斷：${e.message}`);
    say(`（已用掉 ${reqCount} 個 request）`);
  }

  const outPath = join(OUT, "TRUNCATION_IMPACT.md");
  writeFileSync(outPath, log.join("\n"), "utf8");
  console.log(`\n─────────────\n結果已寫到 ${outPath}`);
})();

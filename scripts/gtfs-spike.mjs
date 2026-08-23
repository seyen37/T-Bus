#!/usr/bin/env node
/**
 * gtfs-spike.mjs — TDX GTFS 可行性 spike（唯讀，不改動專案任何 code）
 *
 * 目的：回答三個決定 Option B 划不划算的 unknown
 *   1. 全國 GTFS zip 多大？下載與解壓耗時多久？（決定 Worker / R2 ingest 可不可行）
 *   2. stops.txt 的 stop_id 能不能對應現行 REST API 的 StopUID？（決定要不要重建 ID mapping）
 *   3. parent_station 的填充率如何？能不能取代 mergeStops.ts 的同招牌合併？
 *
 * 用法（在專案根目錄）：
 *   node scripts/gtfs-spike.mjs
 *
 * credentials 直接讀 cloudflare-worker/.dev.vars，不會被印出來，也不會離開這台機器。
 * 產出：spike-out/GTFS_SPIKE_RESULT.md + 下載的 zip（spike-out/ 已加進 .gitignore 建議）
 */

import { readFileSync, writeFileSync, mkdirSync, statSync, createWriteStream, existsSync, readdirSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inflateRawSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "spike-out");
const ZIP = join(OUT, "tdx-gtfs-static.zip");
const EXTRACT = join(OUT, "extracted");

// 可用 TDX_BASE 覆寫（僅供本機 mock 測試用；正常執行不要設）
const BASE = process.env.TDX_BASE ?? "https://tdx.transportdata.tw";
const TOKEN_URL = `${BASE}/auth/realms/TDXConnect/protocol/openid-connect/token`;
const GTFS_URL = `${BASE}/api/gtfs/V3/Map/GTFS/Static`;
const REST_STOPS_URL = `${BASE}/api/basic/v2/Bus/Stop/City/Taipei?$top=200&$format=JSON`;

const log = [];
function say(line) {
  console.log(line);
  log.push(line);
}

// ── 1. credentials ────────────────────────────────────────────────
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
  const id = env.TDX_CLIENT_ID;
  const secret = env.TDX_CLIENT_SECRET;
  if (!id || !secret) throw new Error(".dev.vars 缺 TDX_CLIENT_ID / TDX_CLIENT_SECRET");
  if (/your_.*_here/i.test(id) || /your_.*_here/i.test(secret)) {
    throw new Error(".dev.vars 裡還是 placeholder，請先填入真的 TDX credentials");
  }
  return { id, secret };
}

async function getToken({ id, secret }) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
  });
  if (!res.ok) throw new Error(`token failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  if (!j.access_token) throw new Error("token response 沒有 access_token");
  return j.access_token;
}

// ── 2. 下載全國 GTFS ──────────────────────────────────────────────
async function downloadGtfs(token) {
  say("## 1. 下載全國 GTFS static\n");

  // 436MB 下載一次就夠了，重跑分析不必再抓
  if (existsSync(ZIP)) {
    const bytes = statSync(ZIP).size;
    say(`- 沿用既有檔案 \`spike-out/tdx-gtfs-static.zip\`（**${(bytes / 1024 / 1024).toFixed(1)} MB**）`);
    say(`- 要強制重抓就先刪掉那個檔案`);
    say("");
    return { bytes, ms: 0 };
  }

  const t0 = Date.now();
  const res = await fetch(GTFS_URL, { headers: { Authorization: `Bearer ${token}` } });
  say(`- HTTP status: \`${res.status}\``);
  say(`- Content-Type: \`${res.headers.get("content-type") ?? "(none)"}\``);
  const declared = res.headers.get("content-length");
  say(`- Content-Length header: ${declared ? `${(+declared / 1024 / 1024).toFixed(1)} MB` : "(未提供)"}`);
  if (!res.ok) {
    say(`- ❌ 下載失敗：${(await res.text()).slice(0, 300)}`);
    return null;
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(ZIP));
  const ms = Date.now() - t0;
  const bytes = statSync(ZIP).size;
  say(`- 實際下載大小: **${(bytes / 1024 / 1024).toFixed(1)} MB**`);
  say(`- 下載耗時: **${(ms / 1000).toFixed(1)} s**`);
  say("");
  return { bytes, ms };
}

// ── 3. 解壓 + 檔案結構 ────────────────────────────────────────────
/** 超過這個大小就不解壓，只記錄尺寸（Node 單一 buffer 上限 2GB，Worker 記憶體才 128MB） */
const MAX_INFLATE_BYTES = 64 * 1024 * 1024;

/**
 * 純 Node 的 ZIP 解壓（讀 central directory + inflateRaw）。
 * 不依賴外部 tar / unzip / powershell，跨平台行為一致。
 *
 * 重點：ZIP 的 central directory 本來就記錄每個成員的壓縮前/後大小，
 * 所以「檔案清單與尺寸」不用解壓就拿得到。太大的檔案只列尺寸不解，
 * 避免為了看一眼就把 GB 級的 CSV 讀進記憶體。
 */
function unzipTo(zipPath, destDir) {
  const manifest = [];
  const buf = readFileSync(zipPath);

  // 找 End of Central Directory（簽章 0x06054b50），從尾端往前掃
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65535; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP（找不到 EOCD）");

  const entryCount = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff) throw new Error("ZIP64 格式，此腳本未支援（請回報，檔案應該超過 4GB）");

  let p = cdOffset;
  for (let n = 0; n < entryCount; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`central directory 第 ${n} 筆簽章錯誤`);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) { mkdirSync(join(destDir, name), { recursive: true }); continue; }

    const tooBig = rawSize > MAX_INFLATE_BYTES;
    manifest.push({ name, compSize, rawSize, skipped: tooBig });
    if (tooBig) continue; // 只記尺寸，不解壓

    // local file header：名稱與 extra 長度可能和 central directory 不同，要重讀
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`local header 簽章錯誤: ${name}`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let content;
    if (method === 0) content = raw;
    else if (method === 8) content = inflateRawSync(raw);
    else throw new Error(`不支援的壓縮方式 ${method}: ${name}`);

    const outPath = join(destDir, name);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, content);
  }
  return manifest;
}

const mb = (n) => (n / 1024 / 1024).toFixed(2);

function extract() {
  say("## 2. 檔案清單與尺寸\n");
  mkdirSync(EXTRACT, { recursive: true });
  const t0 = Date.now();
  const manifest = unzipTo(ZIP, EXTRACT);
  const ms = Date.now() - t0;

  const totalRaw = manifest.reduce((s, e) => s + e.rawSize, 0);
  const totalComp = manifest.reduce((s, e) => s + e.compSize, 0);

  say(`- 成員檔數: ${manifest.length}`);
  say(`- 壓縮後合計: **${mb(totalComp)} MB**`);
  say(`- 解壓後合計: **${mb(totalRaw)} MB**（膨脹 ${(totalRaw / totalComp).toFixed(1)} 倍）`);
  say("");
  say("| 檔案 | 壓縮後 | 解壓後 | 是否解出 |");
  say("|------|-------:|-------:|:--------:|");
  for (const e of manifest.sort((a, b) => b.rawSize - a.rawSize)) {
    say(`| \`${e.name}\` | ${mb(e.compSize)} MB | ${mb(e.rawSize)} MB | ${e.skipped ? `略過（>${MAX_INFLATE_BYTES / 1024 / 1024}MB）` : "✅"} |`);
  }
  say("");
  say(`> 對照：Cloudflare Worker 記憶體上限 **128 MB**、KV 單筆上限 **25 MB**。`);
  say("");
  say(`- 讀清單 + 解出小檔耗時: **${(ms / 1000).toFixed(1)} s**`);
  say("");
  return ms;
}

function findFile(name, dir = EXTRACT) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) { const r = findFile(name, full); if (r) return r; }
    else if (e.name.toLowerCase() === name) return full;
  }
  return null;
}

/** 極簡 CSV parser — 夠應付 GTFS（處理雙引號包住的逗號） */
function parseCsv(text, limit = Infinity) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const split = (line) => {
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') q = false;
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ",") { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out;
  };
  const header = split(lines[0]).map((h) => h.replace(/^﻿/, "").trim());
  const rows = [];
  for (let i = 1; i < lines.length && rows.length < limit; i++) {
    const cells = split(lines[i]);
    const o = {};
    header.forEach((h, j) => { o[h] = cells[j] ?? ""; });
    rows.push(o);
  }
  return { header, rows, totalLines: lines.length - 1 };
}

// ── 4. stops.txt 分析 ─────────────────────────────────────────────
async function analyseStops(token) {
  say("## 3. stops.txt 分析\n");
  const p = findFile("stops.txt");
  if (!p) { say("- ❌ 找不到 stops.txt"); return; }

  const text = readFileSync(p, "utf8");
  const { header, rows, totalLines } = parseCsv(text);
  say(`- 總站點數: **${totalLines.toLocaleString()}**`);
  say(`- 欄位: \`${header.join(", ")}\``);

  const has = (f) => header.includes(f);
  say(`- 有 parent_station 欄位: **${has("parent_station") ? "是" : "否"}**`);
  say(`- 有 location_type 欄位: **${has("location_type") ? "是" : "否"}**`);

  if (has("parent_station")) {
    const filled = rows.filter((r) => r.parent_station && r.parent_station.trim()).length;
    say(`- parent_station 填充率: **${((filled / rows.length) * 100).toFixed(1)}%** (${filled}/${rows.length})`);
    say(`  > 這是決定能否取代 mergeStops.ts 的關鍵。填充率低 = 不能取代。`);
  }

  say("\n前 5 筆 stop_id 樣本：");
  for (const r of rows.slice(0, 5)) {
    say(`  - \`${r.stop_id}\` — ${r.stop_name}${has("parent_station") ? ` (parent: \`${r.parent_station || "-"}\`)` : ""}`);
  }

  // stop_id 格式分布
  const patterns = new Map();
  for (const r of rows) {
    const pat = (r.stop_id || "")
      .replace(/[0-9]+/g, "#")
      .replace(/[A-Z]{2,}/g, "A")
      .slice(0, 20);
    patterns.set(pat, (patterns.get(pat) ?? 0) + 1);
  }
  say("\nstop_id 格式分布（數字→#、連續大寫→A）：");
  for (const [pat, n] of [...patterns].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    say(`  - \`${pat}\` × ${n}`);
  }

  // ── 關鍵比對：GTFS stop_id vs REST StopUID ──
  say("\n### stop_id ↔ StopUID 對應實測\n");
  const res = await fetch(REST_STOPS_URL, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) {
    say(`- ⚠️ 取 REST 台北站點失敗 (HTTP ${res.status})，跳過比對`);
    return;
  }
  const restStops = await res.json();
  const restUIDs = new Set(restStops.map((s) => s.StopUID));
  const restIDs = new Set(restStops.map((s) => s.StopID));
  const gtfsIds = new Set(rows.map((r) => r.stop_id));

  const hitUID = [...restUIDs].filter((u) => gtfsIds.has(u)).length;
  const hitID = [...restIDs].filter((i) => gtfsIds.has(i)).length;

  say(`- REST 台北樣本站數: ${restStops.length}`);
  say(`- GTFS stop_id 直接命中 **StopUID**: **${hitUID}/${restUIDs.size}** (${((hitUID / restUIDs.size) * 100).toFixed(1)}%)`);
  say(`- GTFS stop_id 直接命中 **StopID**:  **${hitID}/${restIDs.size}** (${((hitID / restIDs.size) * 100).toFixed(1)}%)`);
  say("");
  if (hitUID / restUIDs.size > 0.9) {
    say("- ✅ stop_id ≈ StopUID，favorite 的 localStorage 資料可無痛沿用");
  } else if (hitID / restIDs.size > 0.9) {
    say("- ⚠️ stop_id ≈ StopID（不含城市前綴），需要自建 city prefix mapping");
  } else {
    say("- ❌ 兩者都對不上，GTFS 用的是獨立 ID space，遷移要重建整套 mapping + 使用者 favorite 會全部失效");
  }
}

// ── main ──────────────────────────────────────────────────────────
(async () => {
  mkdirSync(OUT, { recursive: true });
  say("# TDX GTFS Spike 實測結果\n");
  say(`執行時間: ${new Date().toISOString()}\n`);
  try {
    const creds = loadCreds();
    say("- credentials 讀取成功（內容不輸出）\n");
    const token = await getToken(creds);
    const dl = await downloadGtfs(token);
    if (dl) {
      extract();
      await analyseStops(token);
    }
  } catch (e) {
    say(`\n❌ 中斷：${e.message}`);
  }
  const outPath = join(OUT, "GTFS_SPIKE_RESULT.md");
  writeFileSync(outPath, log.join("\n"), "utf8");
  console.log(`\n─────────────\n結果已寫到 ${outPath}`);
  console.log("把這個檔案貼回對話，我接著判讀。");
})();

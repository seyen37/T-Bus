#!/usr/bin/env node
/**
 * probe-select.mjs — 驗證 `$select` 欄位清單真的被 TDX 接受，而且欄位真的回得來
 *
 * 起因：把 city stops 改成「$select 只抓需要的欄位 + 分頁 + 壓成精簡格式」時，
 * `$select` 打錯欄位名 TDX 會直接 400，而單元測試的 fetch 是假的，攔不到這種錯。
 * 快取一存就是 24 小時，沒先驗就上線等於拿線上服務當測試。
 *
 * 2026-08-21 第一次跑就抓到：`LocationTown` 回
 *   「odata語法錯誤: No property or field 'LocationTown' exists in type 'BusStop'」
 * —— 那個欄位根本不存在，所以 `town` 從專案第一天就是空的，只是 optional 蓋住了。
 *
 * 這支花 3 個 request（TDX 每分鐘 5 次），問三件事：
 *   1. 這串 $select 會不會 400
 *   2. 台北 / 新北 各自實際回了哪些 key
 *   3. **不帶 $select** 時 BusStop 到底有哪些欄位 —— 想加欄位前先看這一份，
 *      不要再用猜的
 *
 * 用法（專案根目錄）：node scripts/probe-select.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://tdx.transportdata.tw";
const TOKEN_URL = `${BASE}/auth/realms/TDXConnect/protocol/openid-connect/token`;
const API = `${BASE}/api/basic`;

// 跟 src/tdx-endpoints.ts 的 STOP_SELECT 一字不差
const SELECT =
  "StopUID,StopName,StopPosition,StopAddress,Bearing,City,LocationCityCode";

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const token = await getToken(loadCreds());
  for (const city of ["Taipei", "NewTaipei"]) {
    const url =
      `${API}/v2/Bus/Stop/City/${city}?$top=3&$select=${SELECT}&$format=JSON`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    console.log(`\n=== ${city} → HTTP ${res.status} ===`);
    if (!res.ok) {
      console.log((await res.text()).slice(0, 400));
      continue;
    }
    const rows = await res.json();
    console.log(`筆數 ${rows.length}`);
    console.log(`回傳的 key：${Object.keys(rows[0] ?? {}).join(", ")}`);
    console.log(JSON.stringify(rows[0], null, 2));
    await sleep(13_000);
  }

  // 第 3 發：不帶 $select，看 BusStop 的完整欄位清單。
  // 以後想加欄位進 STOP_SELECT，先看這裡有沒有，不要照著型別定義猜。
  const full = await fetch(`${API}/v2/Bus/Stop/City/Taipei?$top=1&$format=JSON`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  console.log(`\n=== Taipei 完整欄位（無 $select）→ HTTP ${full.status} ===`);
  if (full.ok) {
    const rows = await full.json();
    console.log(`BusStop 實際有的欄位：\n  ${Object.keys(rows[0] ?? {}).join("\n  ")}`);
  } else {
    console.log((await full.text()).slice(0, 400));
  }
})();

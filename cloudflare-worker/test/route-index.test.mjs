/**
 * 路線索引行為測試 —— 去重、終點站、城市標籤。
 *
 * 這三件事的根因都在「TDX 實際回什麼欄位」，所以 fixture 刻意照 2026-08
 * 實測到的真實形狀寫：
 *   - StopOfRoute 一條附屬路線一筆，沒有任何終點欄位
 *   - EstimatedTimeOfArrival 沒有終點欄位，null 欄位整個被省略
 *   - Stop 沒有 LocationCity，只有 LocationCityCode / City
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

let tdxCalls = [];
let stopsPayload;
let stopOfRoutePayload;
let routesPayload;
let etaPayload;

// TPE1 = 我們要檢查的站，故意設成「業管台北、實際在新北」
const STOP_TPE1 = {
  StopUID: "TPE1",
  StopID: "1",
  StopName: { Zh_tw: "中山市場", En: "Zhongshan Market" },
  StopPosition: { PositionLat: 25.05, PositionLon: 121.52 },
  StopAddress: "中山北路1段85號",
  Bearing: "N",
  City: "Taipei",
  CityCode: "TPE",
  LocationCityCode: "NWT",
  // 注意：沒有 LocationCity，這正是實測台北市回應的樣子
};

/** 310：兩個方向各有 2 筆附屬路線 → 原本會讓卡片出現 4 次「310」 */
function subRoute(subUid, direction, terminusName, terminusUid) {
  return {
    RouteUID: "TPE16112",
    RouteID: "16112",
    RouteName: { Zh_tw: "310" },
    Direction: direction,
    SubRouteUID: subUid,
    SubRouteName: { Zh_tw: `310往${terminusName}` },
    Stops: [
      // 故意把站序打亂，驗證終點是靠 StopSequence 取最大值而不是靠陣列順序
      { StopUID: terminusUid, StopName: { Zh_tw: terminusName }, StopSequence: 2 },
      { StopUID: "TPE1", StopName: { Zh_tw: "中山市場" }, StopSequence: 1 },
    ],
  };
}

function resetFixtures() {
  stopsPayload = [STOP_TPE1];
  // 站序最後一站刻意跟車頭牌不同名，這樣才驗得出哪個優先
  //   dir 0：站序終點「捷運芝山站(福國)」 vs 車頭牌「士林」
  //   dir 1：站序終點「板橋公車站」       vs 車頭牌「板橋」
  stopOfRoutePayload = [
    subRoute("TPE158872", 0, "捷運芝山站(福國)", "TPE9"),
    subRoute("TPE158874", 0, "捷運芝山站(福國)", "TPE9"),
    subRoute("TPE158873", 1, "板橋公車站", "TPE8"),
    subRoute("TPE158875", 1, "板橋公車站", "TPE8"),
  ];
  // 車頭牌：310 的牌子寫「板橋 ↔ 士林」，跟站序最後一站（士林站/板橋站）不同
  routesPayload = [
    {
      RouteUID: "TPE16112",
      RouteID: "16112",
      RouteName: { Zh_tw: "310" },
      DepartureStopNameZh: "板橋",
      DestinationStopNameZh: "士林",
    },
  ];
  etaPayload = [
    {
      StopUID: "TPE1",
      StopID: "1",
      RouteUID: "TPE16112",
      RouteID: "16112",
      RouteName: { Zh_tw: "310" },
      Direction: 0,
      EstimateTime: 120,
      StopStatus: 0,
      // 真實回應沒有任何終點欄位
    },
  ];
}

function installFakeFetch() {
  tdxCalls = [];
  resetFixtures();
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), {
        headers: { "content-type": "application/json" },
      });
    }
    tdxCalls.push(u);
    let body;
    if (u.includes("/Bus/StopOfRoute/")) body = stopOfRoutePayload;
    else if (u.includes("/Bus/Route/")) body = routesPayload;
    else if (u.includes("/Bus/EstimatedTimeOfArrival/")) body = etaPayload;
    else body = stopsPayload;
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

/**
 * 注意：對 tdx-endpoints.js 加 query string 重新載入，並不會讓它 import 的
 * tdx-client.js 也跟著換一份（相對路徑沒帶 query），所以記憶體快取會跨測試
 * 殘留。每個測試前明確清掉。
 */
async function freshModules() {
  const client = await import("../dist/tdx-client.js");
  client.clearMemoryCache();
  client.invalidateTdxToken();
  return await import("../dist/tdx-endpoints.js");
}
const load = () => freshModules();

describe("路線去重", () => {
  beforeEach(() => installFakeFetch());

  test("同路線的多筆附屬路線，同一站只留一筆（每個方向各一）", async () => {
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);

    const target = stops.find((s) => s.stopId === "TPE1");
    assert.ok(target, "應該找得到 TPE1");
    assert.equal(
      target.routes.length,
      2,
      `4 筆附屬路線應收斂成 2 筆（去程+返程），實得 ${JSON.stringify(target.routes)}`,
    );

    const keys = target.routes.map((r) => `${r.routeId}|${r.direction}`).sort();
    assert.deepEqual(keys, ["TPE16112|0", "TPE16112|1"]);
  });

  test("stop detail 也走同一份索引，去重結果一致", async () => {
    const { getStopDetail } = await load();
    const detail = await getStopDetail(env(), "TPE1");

    assert.ok(detail);
    assert.equal(detail.routes.length, 2);
  });

  test("stop detail 不再額外打帶 $filter 的 StopOfRoute", async () => {
    const { getStopDetail } = await load();
    await getStopDetail(env(), "TPE1");

    const filtered = tdxCalls.filter(
      (u) => u.includes("/Bus/StopOfRoute/") && u.includes("filter"),
    );
    assert.equal(
      filtered.length,
      0,
      `不該有帶 filter 的 StopOfRoute 呼叫，實際：${filtered.join(", ")}`,
    );
  });
});

describe("終點站名", () => {
  beforeEach(() => installFakeFetch());

  async function destinationsByDir() {
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);
    const target = stops.find((s) => s.stopId === "TPE1");
    return Object.fromEntries(target.routes.map((r) => [r.direction, r.destination]));
  }

  test("★ 車頭牌優先於站序最後一站，而且方向要正確", async () => {
    const byDir = await destinationsByDir();
    // 站序終點是「捷運芝山站(福國)」/「板橋公車站」，但使用者要看的是車頭牌
    assert.equal(byDir[0], "士林", "dir 0 應取 DestinationStopNameZh");
    assert.equal(byDir[1], "板橋", "dir 1 應取 DepartureStopNameZh");
  });

  test("沒有車頭牌時退回站序最後一站", async () => {
    routesPayload = [];
    const byDir = await destinationsByDir();
    assert.equal(byDir[0], "捷運芝山站(福國)");
    assert.equal(byDir[1], "板橋公車站");
  });

  test("Route API 掛掉時仍能運作，只是退回站序最後一站", async () => {
    const { searchNearbyStops } = await load();
    globalThis.fetch = (function (orig) {
      return async (url, init) => {
        if (String(url).includes("/Bus/Route/")) {
          return new Response("boom", { status: 500 });
        }
        return orig(url, init);
      };
    })(globalThis.fetch);

    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);
    const target = stops.find((s) => s.stopId === "TPE1");
    assert.equal(target.routes.length, 2, "路線不能因為頭尾牌拿不到就消失");
    assert.ok(
      target.routes.every((r) => r.destination !== ""),
      "應退回站序最後一站，不該留空",
    );
  });

  test("退回站序時，終點取 StopSequence 最大的那站而非陣列末端", async () => {
    // fixture 裡終點站被刻意放在陣列第 0 個、StopSequence = 2
    routesPayload = [];
    const byDir = await destinationsByDir();
    assert.ok(
      Object.values(byDir).every((d) => d !== "中山市場"),
      "取錯的話終點會變成起點「中山市場」",
    );
  });

  test("沒有 StopSequence 時退回陣列末端", async () => {
    routesPayload = [];
    stopOfRoutePayload = [
      {
        RouteUID: "TPE1", RouteID: "1", RouteName: { Zh_tw: "藍7" }, Direction: 0,
        Stops: [
          { StopUID: "TPE1", StopName: { Zh_tw: "中山市場" } },
          { StopUID: "TPE9", StopName: { Zh_tw: "終點站" } },
        ],
      },
    ];
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);
    const target = stops.find((s) => s.stopId === "TPE1");

    assert.equal(target.routes[0].destination, "終點站");
  });

  test("ETA 的終點由路線索引補上（ETA 回應本身沒有這個欄位）", async () => {
    const { getStopETA } = await load();
    const { etas } = await getStopETA(env(), "TPE1");

    assert.equal(etas.length, 1);
    assert.equal(etas[0].destination, "士林", "ETA 終點應該從索引補回來");
    assert.equal(etas[0].etaSeconds, 120);
  });

  test("nearby 帶回的 nextETAs 也要有終點", async () => {
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);
    const target = stops.find((s) => s.stopId === "TPE1");

    assert.equal(target.nextETAs.length, 1);
    assert.equal(target.nextETAs[0].destination, "士林");
  });

  test("路線索引壞掉時 ETA 仍要回得去，只是終點留空", async () => {
    const { getStopETA } = await load();
    globalThis.fetch = (function (orig) {
      return async (url, init) => {
        if (String(url).includes("/Bus/StopOfRoute/")) {
          return new Response("boom", { status: 500 });
        }
        return orig(url, init);
      };
    })(globalThis.fetch);

    const { etas } = await getStopETA(env(), "TPE1");
    assert.equal(etas.length, 1, "ETA 不能因為索引失敗就消失");
    assert.equal(etas[0].destination, "");
    assert.equal(etas[0].etaSeconds, 120);
  });
});

describe("城市標籤", () => {
  beforeEach(() => installFakeFetch());

  test("用 LocationCityCode 而不是 City", async () => {
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);
    const target = stops.find((s) => s.stopId === "TPE1");

    // LocationCityCode=NWT（實際在新北）優先於 City=Taipei（業管單位）
    assert.equal(target.city, "NewTaipei");
  });

  test("就算 TDX 回了 LocationCity 也不理它，一律用 LocationCityCode", async () => {
    // 2026-08-21 起 city stops 改用 $select，而 STOP_SELECT 沒有要 LocationCity
    // （那個欄位從沒在實際回應裡出現過，$select 打錯欄位 TDX 會直接 400）。
    // 既然線上永遠拿不到，就不該留一段「有就用」的分支：那會讓不同縣市一下回
    // 中文一下回英文代稱。這條守的是「不管上游多給什麼，標籤格式一致」。
    stopsPayload = [{ ...STOP_TPE1, LocationCity: "臺北市" }];
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);

    assert.equal(stops.find((s) => s.stopId === "TPE1").city, "NewTaipei");
  });

  test("LocationCityCode 是沒見過的代碼時，退回 City", async () => {
    stopsPayload = [{ ...STOP_TPE1, LocationCityCode: "ZZZ" }];
    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);

    assert.equal(stops.find((s) => s.stopId === "TPE1").city, "Taipei");
  });

  test("三個欄位都沒有時是空字串，不是 undefined", async () => {
    const bare = { ...STOP_TPE1 };
    delete bare.City;
    delete bare.CityCode;
    delete bare.LocationCityCode;
    stopsPayload = [bare];

    const { searchNearbyStops } = await load();
    const { stops } = await searchNearbyStops(env(), 25.05, 121.52, 500);

    assert.equal(stops.find((s) => s.stopId === "TPE1").city, "");
  });
});

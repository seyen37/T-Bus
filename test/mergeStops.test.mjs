/**
 * mergeSamePhysicalStops 行為測試（node --test）
 *
 * 重點是「單筆也要去重」—— 原本有一條 arr.length === 1 就直接 pass-through
 * 的捷徑，導致孤立站牌會跳過 mergeRoutes / mergeETAs，同一條路線的重複 badge
 * 直接顯示在卡片上。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mergeSamePhysicalStops } from "../dist-test/commuter/lib/mergeStops.js";

const route = (id, dir, dest = "士林") => ({
  routeId: id,
  routeNameZh: id.replace("TPE", ""),
  direction: dir,
  destination: dest,
});

const eta = (id, dir, sec) => ({
  ...route(id, dir),
  etaSeconds: sec,
  status: sec === null ? "no_service" : "normal",
});

function stop(overrides = {}) {
  return {
    stopId: "TPE1",
    stopNameZh: "中山市場",
    stopNameEn: "Zhongshan Market",
    city: "Taipei",
    lat: 25.05,
    lon: 121.52,
    bearing: "N",
    address: "中山北路1段85號",
    distanceM: 200,
    routes: [],
    nextETAs: [],
    ...overrides,
  };
}

describe("單筆站牌", () => {
  test("★ 重複路線要被去重（原本的捷徑會漏掉這個）", () => {
    const input = [
      stop({
        routes: [route("TPE16112", 0), route("TPE16112", 0), route("TPE16112", 0)],
      }),
    ];
    const out = mergeSamePhysicalStops(input);

    assert.equal(out.length, 1);
    assert.equal(out[0].routes.length, 1, "同 routeId + direction 只該留一筆");
  });

  test("重複 ETA 也要去重，並保留較快到站那筆", () => {
    const input = [
      stop({
        nextETAs: [eta("TPE16112", 0, 900), eta("TPE16112", 0, 120)],
      }),
    ];
    const out = mergeSamePhysicalStops(input);

    assert.equal(out[0].nextETAs.length, 1);
    assert.equal(out[0].nextETAs[0].etaSeconds, 120);
  });

  test("不同方向不合併", () => {
    const input = [stop({ routes: [route("TPE16112", 0), route("TPE16112", 1)] })];
    const out = mergeSamePhysicalStops(input);

    assert.equal(out[0].routes.length, 2);
  });

  test("其他欄位原樣保留", () => {
    const input = [stop({ routes: [route("TPE1", 0)] })];
    const out = mergeSamePhysicalStops(input);

    assert.equal(out[0].stopId, "TPE1");
    assert.equal(out[0].stopNameZh, "中山市場");
    assert.equal(out[0].address, "中山北路1段85號");
    assert.equal(out[0].distanceM, 200);
    assert.equal(out[0].bearing, "N");
  });

  test("空陣列不炸", () => {
    assert.deepEqual(mergeSamePhysicalStops([]), []);
  });
});

describe("多筆合併", () => {
  test("同名 + 同向 + 同址 合併成一張卡，路線聯集後去重", () => {
    const input = [
      stop({ stopId: "TPE11438", distanceM: 217, routes: [route("TPE11861", 0)] }),
      stop({ stopId: "TPE12969", distanceM: 220, routes: [route("TPE15521", 1)] }),
      stop({ stopId: "TPE15423", distanceM: 230, routes: [route("TPE16112", 0), route("TPE16112", 0)] }),
    ];
    const out = mergeSamePhysicalStops(input);

    assert.equal(out.length, 1, "三筆同招牌應合併成一張卡");
    assert.equal(out[0].stopId, "TPE11438", "代表站應是最近的那個");
    assert.equal(out[0].distanceM, 217);
    assert.equal(out[0].routes.length, 3, "聯集後去重應剩 3 條");
  });

  test("方向不同就不合併（往南 vs 往北是不同站牌）", () => {
    const input = [
      stop({ stopId: "A", bearing: "N" }),
      stop({ stopId: "B", bearing: "S" }),
    ];
    assert.equal(mergeSamePhysicalStops(input).length, 2);
  });

  test("站名不同就不合併", () => {
    const input = [
      stop({ stopId: "A", stopNameZh: "中山市場" }),
      stop({ stopId: "B", stopNameZh: "長安東路一段" }),
    ];
    assert.equal(mergeSamePhysicalStops(input).length, 2);
  });

  test("沒有 address 時用 4 位小數座標分組", () => {
    const near = [
      stop({ stopId: "A", address: undefined, lat: 25.050519, lon: 121.522081 }),
      // 差距 < 11m，四捨五入到 4 位小數後同格
      stop({ stopId: "B", address: undefined, lat: 25.0505191, lon: 121.5220811 }),
    ];
    assert.equal(mergeSamePhysicalStops(near).length, 1);

    const far = [
      stop({ stopId: "A", address: undefined, lat: 25.0505, lon: 121.5220 }),
      stop({ stopId: "B", address: undefined, lat: 25.0605, lon: 121.5320 }),
    ];
    assert.equal(mergeSamePhysicalStops(far).length, 2);
  });

  test("結果依距離升序排列", () => {
    const input = [
      stop({ stopId: "A", stopNameZh: "遠", distanceM: 500 }),
      stop({ stopId: "B", stopNameZh: "近", distanceM: 100 }),
      stop({ stopId: "C", stopNameZh: "中", distanceM: 300 }),
    ];
    const out = mergeSamePhysicalStops(input);
    assert.deepEqual(out.map((s) => s.distanceM), [100, 300, 500]);
  });

  test("ETA 依到站秒數升序，null 放最後", () => {
    const input = [
      stop({ stopId: "A", nextETAs: [eta("R1", 0, 900), eta("R2", 0, null)] }),
      stop({ stopId: "B", nextETAs: [eta("R3", 0, 120)] }),
    ];
    const out = mergeSamePhysicalStops(input);
    assert.deepEqual(
      out[0].nextETAs.map((e) => e.etaSeconds),
      [120, 900, null],
    );
  });
});

/**
 * useNearbyStops — 依座標取附近站點清單，支援擴大半徑 fallback。
 *
 * 行為：
 *   1. 先打 primaryRadiusM（預設 500m）
 *   2. 若回傳 0 筆且有 fallbackRadiusM，再打一次 fallback 半徑
 *   3. `expandedTo` 告訴 UI 是否動用了 fallback
 *
 * cleanup：AbortController 確保切換位置時取消 stale request。
 */
import { useCallback, useEffect, useState } from "react";
import type { BusStop } from "../types";
import { searchNearbyStops } from "../data/tdxClient";

interface Options {
  lat: number | null;
  lon: number | null;
  radiusM?: number;
  /** 若 primary 0 筆，自動 retry 這個半徑。設 undefined 關閉 fallback */
  fallbackRadiusM?: number;
}

interface NearbyState {
  loading: boolean;
  stops: BusStop[];
  /** 若非 null，表示實際使用的半徑和 primary 不同（觸發了 fallback） */
  expandedTo: number | null;
  error: unknown | null;
}

export function useNearbyStops({
  lat,
  lon,
  radiusM = 500,
  fallbackRadiusM = 5000,
}: Options): NearbyState & { retry: () => void } {
  const [state, setState] = useState<NearbyState>({
    loading: false,
    stops: [],
    expandedTo: null,
    error: null,
  });
  const [version, setVersion] = useState(0);

  const retry = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (lat == null || lon == null) return;
    const ac = new AbortController();

    async function run() {
      setState((s) => ({ ...s, loading: true, error: null, expandedTo: null }));
      try {
        const primary = await searchNearbyStops(lat!, lon!, radiusM, ac.signal);
        if (ac.signal.aborted) return;

        if (primary.stops.length > 0 || fallbackRadiusM === undefined) {
          setState({ loading: false, stops: primary.stops, expandedTo: null, error: null });
          return;
        }

        // Fallback：擴大搜尋
        const expanded = await searchNearbyStops(lat!, lon!, fallbackRadiusM, ac.signal);
        if (ac.signal.aborted) return;
        setState({
          loading: false,
          stops: expanded.stops,
          expandedTo: expanded.stops.length > 0 ? fallbackRadiusM : null,
          error: null,
        });
      } catch (err) {
        if (ac.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState({ loading: false, stops: [], expandedTo: null, error: err });
      }
    }

    void run();
    return () => ac.abort();
  }, [lat, lon, radiusM, fallbackRadiusM, version]);

  return { ...state, retry };
}

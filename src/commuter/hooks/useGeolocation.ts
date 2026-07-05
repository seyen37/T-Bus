/**
 * useGeolocation — 取得使用者地理座標（一次性，非 watchPosition）。
 *
 * 狀態機：idle → requesting → success | error
 *   - idle：尚未呼叫 request()
 *   - requesting：正在等 browser 回應
 *   - success：coords 已取得
 *   - error：使用者拒絕 / 無法定位 / 不支援
 *
 * 設計選擇：
 * - 一次性 getCurrentPosition（非 watch）——通勤站點搜尋不需要持續更新位置
 * - 不自動觸發；由 UI 呼叫 request()（符合 iOS Safari 要求 user gesture）
 * - timeout 15s 避免卡死
 */
import { useCallback, useState } from "react";

export type GeolocationState =
  | { status: "idle" }
  | { status: "requesting" }
  | { status: "success"; lat: number; lon: number; accuracyM: number; at: number }
  | { status: "error"; message: string; code?: number };

export function useGeolocation() {
  const [state, setState] = useState<GeolocationState>({ status: "idle" });

  const request = useCallback(() => {
    if (!("geolocation" in navigator)) {
      setState({ status: "error", message: "此瀏覽器不支援地理定位" });
      return;
    }

    setState({ status: "requesting" });
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setState({
          status: "success",
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracyM: pos.coords.accuracy,
          at: Date.now(),
        });
      },
      (err) => {
        const msgMap: Record<number, string> = {
          1: "已拒絕定位權限。請到瀏覽器設定重新授權。",
          2: "無法取得位置（GPS / Wi-Fi 訊號不足）。",
          3: "定位請求逾時。",
        };
        setState({
          status: "error",
          message: msgMap[err.code] ?? err.message,
          code: err.code,
        });
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 15_000 },
    );
  }, []);

  return { state, request };
}

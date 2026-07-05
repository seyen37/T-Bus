/**
 * 格式化工具（ETA 文字、距離、顏色）。
 *
 * i18n：`etaLabel` 回傳 i18n key + params，由呼叫端（StopDetailCard）用 t() 翻譯。
 */
import type { StopETA } from "../types";

export interface EtaLabelKey {
  key: string;
  params?: Record<string, string | number>;
}

/** 回傳 i18n key + params，呼叫端用 t(key, params) 展開 */
export function etaLabelKey(eta: StopETA): EtaLabelKey {
  if (eta.etaSeconds === null) {
    return { key: eta.status === "no_service" ? "detail.status.no_service" : "—" };
  }
  const mins = Math.max(1, Math.round(eta.etaSeconds / 60));
  switch (eta.status) {
    case "arriving":
      return { key: "detail.status.arriving" };
    case "approaching":
      return { key: "detail.status.minutes", params: { min: mins } };
    case "last_trip":
      return { key: "detail.status.last_min", params: { min: mins } };
    default:
      return { key: "detail.status.minutes", params: { min: mins } };
  }
}

export function etaColor(eta: StopETA): string {
  switch (eta.status) {
    case "arriving":
      return "#ff6b6b";
    case "approaching":
      return "#ffa726";
    case "last_trip":
      return "#ff6b6b";
    case "no_service":
      return "rgba(255, 255, 255, 0.3)";
    case "normal":
    default:
      return "#4caf50";
  }
}

export function distanceLabel(distanceM: number | undefined): string | null {
  if (distanceM == null || !Number.isFinite(distanceM)) return null;
  if (distanceM < 1000) return `${Math.round(distanceM)} m`;
  return `${(distanceM / 1000).toFixed(1)} km`;
}

/** ISO 字串 → 本地時間 HH:MM:SS */
export function timeOnly(iso: string, locale = "zh-TW"): string {
  try {
    return new Date(iso).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

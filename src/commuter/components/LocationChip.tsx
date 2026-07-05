/**
 * LocationChip — 緊湊版定位狀態/觸發鈕，設計給搜尋列右側的 rightSlot 插槽。
 *
 * 狀態：
 *   idle       → 藍色主要按鈕「📍 使用定位」
 *   requesting → 灰色、disabled「📍 定位中…」
 *   success    → 綠色 chip「✓ ±{accuracy}m ↻」點擊 = 重新取座標
 *   error      → 紅色 chip「⚠️ 重試」點擊 = 再試
 *
 * 高度對齊搜尋列（~46px 含 padding），外框圓角與搜尋列一致。
 */
import type { GeolocationState } from "../hooks/useGeolocation";
import { useT } from "../../i18n";

interface Props {
  state: GeolocationState;
  onRequest: () => void;
}

export function LocationChip({ state, onRequest }: Props) {
  const { t } = useT();

  if (state.status === "success") {
    const accuracy = Math.round(state.accuracyM);
    return (
      <button
        type="button"
        onClick={onRequest}
        title={t("geo.chip.success_hint")}
        aria-label={t("geo.chip.success_hint")}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "0 12px",
          background: "rgba(76, 175, 80, 0.12)",
          border: "1px solid rgba(76, 175, 80, 0.4)",
          borderRadius: 10,
          color: "#a7e6a7",
          fontSize: 12,
          fontFamily: "monospace",
          fontWeight: 600,
          cursor: "pointer",
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: 14 }}>✓</span>
        <span>±{accuracy}m</span>
        <span style={{ opacity: 0.7, fontSize: 13, marginLeft: 2 }}>↻</span>
      </button>
    );
  }

  if (state.status === "error") {
    return (
      <button
        type="button"
        onClick={onRequest}
        title={state.message}
        aria-label={state.message}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "0 12px",
          background: "rgba(255, 107, 107, 0.12)",
          border: "1px solid rgba(255, 107, 107, 0.4)",
          borderRadius: 10,
          color: "#ff9a9a",
          fontSize: 12,
          fontFamily: "monospace",
          fontWeight: 600,
          cursor: "pointer",
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: 14 }}>⚠️</span>
        <span>{t("geo.retry")}</span>
      </button>
    );
  }

  // idle / requesting → 藍色主要按鈕
  const isRequesting = state.status === "requesting";
  return (
    <button
      type="button"
      onClick={onRequest}
      disabled={isRequesting}
      aria-label={isRequesting ? t("geo.locating") : t("geo.chip.idle")}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "0 14px",
        background: "rgba(80, 140, 255, 0.18)",
        border: "1px solid rgba(80, 140, 255, 0.45)",
        borderRadius: 10,
        color: "#fff",
        fontSize: 13,
        fontWeight: 600,
        cursor: isRequesting ? "wait" : "pointer",
        opacity: isRequesting ? 0.65 : 1,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      <span style={{ fontSize: 15 }}>📍</span>
      <span>{isRequesting ? t("geo.locating") : t("geo.chip.idle")}</span>
    </button>
  );
}

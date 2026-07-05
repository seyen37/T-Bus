/**
 * LocationPrompt — 引導使用者授權定位，並顯示當前狀態。
 */
import type { GeolocationState } from "../hooks/useGeolocation";
import { useT } from "../../i18n";

interface Props {
  state: GeolocationState;
  onRequest: () => void;
}

export function LocationPrompt({ state, onRequest }: Props) {
  const { t } = useT();
  if (state.status === "success") {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "10px 14px",
          background: "rgba(76, 175, 80, 0.08)",
          border: "1px solid rgba(76, 175, 80, 0.25)",
          borderRadius: 10,
          fontSize: 12,
          fontFamily: "monospace",
          color: "rgba(255, 255, 255, 0.75)",
        }}
      >
        <span>
          {t("geo.success_meta", {
            lat: state.lat.toFixed(4),
            lon: state.lon.toFixed(4),
            accuracy: Math.round(state.accuracyM),
          })}
        </span>
        <button
          onClick={onRequest}
          style={{
            background: "transparent",
            border: "none",
            color: "rgba(255, 255, 255, 0.5)",
            fontSize: 12,
            cursor: "pointer",
            padding: "2px 8px",
          }}
        >
          {t("geo.relocate")}
        </button>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div
        style={{
          padding: "12px 14px",
          background: "rgba(255, 107, 107, 0.08)",
          border: "1px solid rgba(255, 107, 107, 0.25)",
          borderRadius: 10,
          fontSize: 13,
        }}
      >
        <div style={{ color: "#ff9a9a", marginBottom: 6 }}>{t("geo.error_title")}</div>
        <div style={{ color: "rgba(255, 255, 255, 0.6)", fontSize: 12 }}>{state.message}</div>
        <button
          onClick={onRequest}
          style={{
            marginTop: 8,
            padding: "6px 12px",
            background: "rgba(255, 255, 255, 0.08)",
            border: "1px solid rgba(255, 255, 255, 0.15)",
            borderRadius: 6,
            color: "#fff",
            fontSize: 12,
            fontFamily: "monospace",
            cursor: "pointer",
          }}
        >
          {t("geo.retry")}
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={onRequest}
      disabled={state.status === "requesting"}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        width: "100%",
        padding: "14px 16px",
        background: "rgba(80, 140, 255, 0.15)",
        border: "1px solid rgba(80, 140, 255, 0.4)",
        borderRadius: 12,
        color: "#fff",
        fontSize: 14,
        fontWeight: 600,
        cursor: state.status === "requesting" ? "wait" : "pointer",
        opacity: state.status === "requesting" ? 0.6 : 1,
      }}
    >
      <span style={{ fontSize: 18 }}>📍</span>
      <span>{state.status === "requesting" ? t("geo.locating") : t("geo.cta")}</span>
    </button>
  );
}

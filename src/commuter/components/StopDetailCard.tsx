/**
 * StopDetailCard — 單站詳情 + 各路線即時 ETA 顯示。
 *
 * 資料源：useStopRealtime（每 10 秒 poll）。
 * ETA 為秒數；每 1 秒本地 tick 做倒數視覺效果（不另外打 API）。
 */
import { useEffect, useState } from "react";
import type { BusStopDetail, StopETA } from "../types";
import { useStopRealtime } from "../hooks/useStopRealtime";
import { etaLabelKey, etaColor, timeOnly } from "../lib/format";
import { ErrorCard } from "./ErrorCard";
import { useT } from "../../i18n";

interface Props {
  stop: BusStopDetail;
  isFavorite: boolean;
  onToggleFavorite: () => void;
}

/**
 * 本地每秒遞減 ETA：讓使用者看到倒數變化，不用每秒打 API。
 * 每 10 秒真實刷新由 useStopRealtime 處理，本地 tick 只是視覺插值。
 */
function useLocalDecay(etas: StopETA[], fetchedAt: string | null): StopETA[] {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  if (!fetchedAt) return etas;
  const baseMs = new Date(fetchedAt).getTime();
  const deltaS = Math.max(0, Math.floor((nowMs - baseMs) / 1000));

  return etas.map((e) => {
    if (e.etaSeconds === null) return e;
    const decayed = Math.max(0, e.etaSeconds - deltaS);
    // status 依新 ETA 重算（簡化邏輯：0 秒也算 arriving）
    let status = e.status;
    if (e.status !== "last_trip" && e.status !== "no_service") {
      if (decayed < 60) status = "arriving";
      else if (decayed < 180) status = "approaching";
      else status = "normal";
    }
    return { ...e, etaSeconds: decayed, status };
  });
}

export function StopDetailCard({ stop, isFavorite, onToggleFavorite }: Props) {
  const { t, locale } = useT();
  const { loading, etas, fetchedAt, error, retry } = useStopRealtime(stop.stopId);
  const decayed = useLocalDecay(etas.length > 0 ? etas : stop.routes.map((r) => ({ ...r, etaSeconds: null, status: "no_service" as const })), fetchedAt);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Stop header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "16px 18px",
          background: "rgba(80, 140, 255, 0.08)",
          border: "1px solid rgba(80, 140, 255, 0.25)",
          borderRadius: 12,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: 0.5 }}>
            {stop.stopNameZh}
          </div>
          <div
            style={{
              marginTop: 4,
              fontSize: 12,
              color: "rgba(255, 255, 255, 0.5)",
              fontFamily: "monospace",
            }}
          >
            {stop.city} · {stop.stopId}
          </div>
        </div>
        <button
          onClick={onToggleFavorite}
          aria-label={isFavorite ? t("list.fav.remove") : t("list.fav.add")}
          style={{
            background: "transparent",
            border: "none",
            fontSize: 28,
            lineHeight: 1,
            cursor: "pointer",
            color: isFavorite ? "#ffc857" : "rgba(255, 255, 255, 0.3)",
          }}
        >
          {isFavorite ? "★" : "☆"}
        </button>
      </div>

      {/* Meta */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: 11,
          fontFamily: "monospace",
          color: "rgba(255, 255, 255, 0.4)",
          padding: "0 4px",
        }}
      >
        <span>{fetchedAt ? t("detail.updated_at", { time: timeOnly(fetchedAt, locale) }) : t("detail.loading")}</span>
        <span>
          {loading && t("detail.refreshing")}
          {t("detail.routes_count", { count: decayed.length })}
        </span>
      </div>

      {error != null && <ErrorCard error={error} onRetry={retry} />}

      {/* Route ETAs */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {decayed.map((e) => (
          <div
            key={`${e.routeId}-${e.direction}`}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              padding: "14px 16px",
              background: "rgba(255, 255, 255, 0.04)",
              border: "1px solid rgba(255, 255, 255, 0.08)",
              borderRadius: 10,
            }}
          >
            <div
              style={{
                minWidth: 52,
                padding: "4px 10px",
                background: "rgba(80, 140, 255, 0.2)",
                border: "1px solid rgba(80, 140, 255, 0.4)",
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 700,
                fontFamily: "monospace",
                textAlign: "center",
                color: "#a0c4ff",
              }}
            >
              {e.routeNameZh}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, color: "rgba(255, 255, 255, 0.9)" }}>
                {t("detail.toward", { dest: e.destination })}
              </div>
              {e.status === "last_trip" && (
                <div style={{ fontSize: 10, color: "#ff9a9a", marginTop: 2 }}>
                  {t("detail.last_trip")}
                </div>
              )}
            </div>
            <div
              style={{
                fontSize: 15,
                fontWeight: 700,
                fontFamily: "monospace",
                color: etaColor(e),
                minWidth: 78,
                textAlign: "right",
              }}
            >
              {(() => {
                const k = etaLabelKey(e);
                return k.key === "—" ? "—" : t(k.key, k.params);
              })()}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

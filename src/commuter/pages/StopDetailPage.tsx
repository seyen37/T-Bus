/**
 * StopDetailPage — /stop/:stopId
 *
 * 負責抓站點詳情（routes），交給 StopDetailCard 處理 ETA 展示。
 * 若 stopId 不存在或 fetch 失敗，顯示 404 卡片。
 */
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { BusStopDetail } from "../types";
import { getStopDetail, ApiError } from "../data/tdxClient";
import { useFavorites } from "../hooks/useFavorites";
import { StopDetailCard } from "../components/StopDetailCard";
import { ErrorCard } from "../components/ErrorCard";
import { useT } from "../../i18n";

export function StopDetailPage() {
  const { t } = useT();
  const { stopId } = useParams<{ stopId: string }>();
  const favorites = useFavorites();

  const [stop, setStop] = useState<BusStopDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [version, setVersion] = useState(0);
  const retry = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!stopId) return;
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setNotFound(false);
    getStopDetail(stopId, ac.signal)
      .then((detail) => {
        if (ac.signal.aborted) return;
        setStop(detail);
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
        } else {
          setError(err);
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [stopId, version]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Link
        to="/commuter"
        style={{
          fontSize: 13,
          fontFamily: "monospace",
          color: "rgba(255, 255, 255, 0.6)",
          textDecoration: "none",
          padding: "6px 0",
        }}
      >
        {t("detail.back")}
      </Link>

      {loading && (
        <div
          style={{
            padding: "48px 16px",
            textAlign: "center",
            color: "rgba(255, 255, 255, 0.4)",
            fontSize: 14,
          }}
        >
          {t("detail.loading")}
        </div>
      )}

      {notFound && (
        <div
          style={{
            padding: "32px 16px",
            textAlign: "center",
            background: "rgba(255, 107, 107, 0.08)",
            border: "1px solid rgba(255, 107, 107, 0.25)",
            borderRadius: 12,
            color: "#ff9a9a",
          }}
        >
          {t("detail.notfound", { id: stopId ?? "" })}
        </div>
      )}

      {error != null && <ErrorCard error={error} onRetry={retry} />}

      {stop && (
        <StopDetailCard
          stop={stop}
          isFavorite={favorites.has(stop.stopId)}
          onToggleFavorite={() => favorites.toggle(stop.stopId)}
        />
      )}
    </div>
  );
}

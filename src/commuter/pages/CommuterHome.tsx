/**
 * CommuterHome — 通勤模式首頁。
 *
 * 區塊順序：
 *   1. 假日 / 週末 badge（條件式）
 *   2. 搜尋列 + LocationChip（合併成一列）
 *   3. 附近站點（inline compact header + 地圖 + 列表；location success 才顯示）
 *   4. 我的最愛
 *
 * 版面：2026-04 header 緊湊化
 *   - 原 LocationPrompt 全寬卡 → 併入搜尋列右側 chip
 *   - 原 "附近站點" h2 獨佔列 → 改 inline compact header（右側帶 expanded 警示）
 */
import type { CSSProperties } from "react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { BusStop } from "../types";
import { useFavorites } from "../hooks/useFavorites";
import { useGeolocation } from "../hooks/useGeolocation";
import { useNearbyStops } from "../hooks/useNearbyStops";
import { mergeSamePhysicalStops } from "../lib/mergeStops";
import { StopSearchBar } from "../components/StopSearchBar";
import { StopList } from "../components/StopList";
import { LocationChip } from "../components/LocationChip";
import { FavoriteStopsSection } from "../components/FavoriteStopsSection";
import { ErrorCard } from "../components/ErrorCard";
import { CommuterMiniMap } from "../components/CommuterMiniMap";
import { useHolidayBadge } from "../hooks/useHolidayBadge";
import { useT } from "../../i18n";

const PRIMARY_RADIUS_M = 500;
const FALLBACK_RADIUS_M = 5000;

export function CommuterHome() {
  const { t } = useT();
  const favorites = useFavorites();
  const { state: geoState, request: requestGeo } = useGeolocation();
  const holidayInfo = useHolidayBadge();

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<BusStop[]>([]);

  const userLat = geoState.status === "success" ? geoState.lat : null;
  const userLon = geoState.status === "success" ? geoState.lon : null;
  const nearby = useNearbyStops({
    lat: userLat,
    lon: userLon,
    radiusM: PRIMARY_RADIUS_M,
    fallbackRadiusM: FALLBACK_RADIUS_M,
  });

  // 把同一根實體招牌（同名 + 同向 + 同址）的多個 StopUID 合併成一張卡，
  // 避免附近列表出現「福林橋 往南」重複 3-4 次的視覺雜訊。
  const mergedNearby = useMemo(
    () => mergeSamePhysicalStops(nearby.stops),
    [nearby.stops],
  );

  // 搜尋結果同樣要合併。原本只有附近列表有合併，搜尋「中山市場」會一次跳出
  // 十幾張一模一樣的卡片。
  const mergedSearchResults = useMemo(
    () => mergeSamePhysicalStops(searchResults),
    [searchResults],
  );

  const showingSearch = searchQuery.length > 0;
  const showNearby = !showingSearch;
  const locationSuccess = geoState.status === "success";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* 假日 / 週末 badge */}
      {(holidayInfo.isHoliday || holidayInfo.isWeekend) && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "8px 12px",
            background: holidayInfo.isHoliday
              ? "rgba(255, 107, 107, 0.1)"
              : "rgba(255, 200, 87, 0.08)",
            border: `1px solid ${holidayInfo.isHoliday
              ? "rgba(255, 107, 107, 0.3)"
              : "rgba(255, 200, 87, 0.25)"}`,
            borderRadius: 10,
            fontSize: 12,
          }}
        >
          <span style={{ fontSize: 16, lineHeight: 1 }}>
            {holidayInfo.isHoliday ? "🎉" : "🌴"}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontWeight: 600,
                color: holidayInfo.isHoliday ? "#ff9a9a" : "#ffc857",
              }}
            >
              {holidayInfo.isHoliday
                ? t("home.holiday.title", { name: holidayInfo.holiday?.name ?? "" })
                : t("home.weekend.title")}
            </div>
            <div style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.55)" }}>
              {t("home.holiday.hint")}
            </div>
          </div>
        </div>
      )}

      {/* 搜尋列 + LocationChip（合為一列） */}
      <StopSearchBar
        onResults={(stops, q) => {
          setSearchResults(stops);
          setSearchQuery(q);
        }}
        rightSlot={<LocationChip state={geoState} onRequest={requestGeo} />}
      />

      {/* 搜尋結果 */}
      {showingSearch && (
        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <h2 style={inlineHeadingStyle}>
            {t("home.search.heading", { q: searchQuery })}
          </h2>
          {mergedSearchResults.length === 0 ? (
            <div style={emptyCardStyle}>
              {t("home.search.empty", { q: searchQuery })}
              <div style={emptyHintStyle}>
                {t("home.search.empty_hint")}
              </div>
            </div>
          ) : (
            <StopList stops={mergedSearchResults} favorites={favorites} />
          )}
        </section>
      )}

      {/* 附近站點 */}
      {showNearby && locationSuccess && (
        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Inline compact header：標題 + expanded 警示同列 */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              minHeight: 20,
            }}
          >
            <h2 style={{ ...inlineHeadingStyle, margin: 0 }}>
              {t("home.nearby.heading")}
            </h2>
            {nearby.expandedTo != null && !nearby.loading && (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  background: "rgba(255, 200, 87, 0.1)",
                  border: "1px solid rgba(255, 200, 87, 0.25)",
                  borderRadius: 4,
                  color: "rgba(255, 200, 87, 0.9)",
                  fontFamily: "monospace",
                }}
              >
                {t("home.nearby.expanded", {
                  primary: PRIMARY_RADIUS_M,
                  fallback: (nearby.expandedTo / 1000).toFixed(0),
                })}
              </span>
            )}
          </div>

          {nearby.loading && (
            <div
              style={{
                padding: "14px",
                textAlign: "center",
                color: "rgba(255, 255, 255, 0.4)",
                fontSize: 13,
              }}
            >
              {t("home.nearby.searching")}
            </div>
          )}
          {nearby.error != null && (
            <ErrorCard error={nearby.error} onRetry={nearby.retry} />
          )}
          {!nearby.loading && nearby.error == null && mergedNearby.length === 0 && (
            <div style={emptyCardStyle}>
              {t("home.nearby.empty", { km: (FALLBACK_RADIUS_M / 1000).toFixed(0) })}
              <div style={emptyHintStyle}>{t("home.nearby.empty_hint")}</div>
            </div>
          )}
          {!nearby.loading && nearby.error == null && mergedNearby.length > 0 && (
            <>
              <CommuterMiniMap
                user={{ lat: geoState.lat, lon: geoState.lon }}
                stops={mergedNearby}
                expanded={nearby.expandedTo != null}
              />
              <StopList stops={mergedNearby} favorites={favorites} />
            </>
          )}
        </section>
      )}

      {/* 我的最愛 */}
      {showNearby && (
        <>
          <FavoriteStopsSection stopIds={favorites.stopIds} favorites={favorites} />
          {favorites.stopIds.length === 0 && locationSuccess && (
            <div
              style={{
                padding: "10px 14px",
                textAlign: "center",
                color: "rgba(255, 255, 255, 0.35)",
                fontSize: 12,
                fontStyle: "italic",
              }}
            >
              {t("home.favorites.empty_cta")}
            </div>
          )}
        </>
      )}

      {/* Idle 狀態的「或直接試試」提示（定位還沒同意時） */}
      {showNearby && geoState.status === "idle" && (
        <div
          style={{
            padding: "6px 14px",
            fontSize: 11,
            color: "rgba(255, 255, 255, 0.35)",
            fontFamily: "monospace",
            textAlign: "center",
          }}
        >
          {t("home.idle.try")}{" "}
          <Link to="/stop/TPE-100520" style={{ color: "#a0c4ff" }}>
            忠孝復興站
          </Link>
        </div>
      )}
    </div>
  );
}

// ──────────────────────────────────────────────────
// 共用 styles
// ──────────────────────────────────────────────────
const inlineHeadingStyle: CSSProperties = {
  margin: 0,
  fontSize: 12,
  fontFamily: "monospace",
  letterSpacing: 1.5,
  color: "rgba(255, 255, 255, 0.5)",
  fontWeight: 600,
};

const emptyCardStyle: CSSProperties = {
  padding: "18px 16px",
  textAlign: "center",
  color: "rgba(255, 255, 255, 0.45)",
  fontSize: 13,
  background: "rgba(255, 255, 255, 0.04)",
  border: "1px solid rgba(255, 255, 255, 0.08)",
  borderRadius: 10,
};

const emptyHintStyle: CSSProperties = {
  fontSize: 11,
  marginTop: 6,
  color: "rgba(255, 255, 255, 0.3)",
};

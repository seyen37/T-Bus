/**
 * StopList — 通用站點列表。
 *
 * 雙欄版面（2026-04 重排）：
 *   LEFT 欄（1fr）：站名 + 方位、city/town/距離/stopCode、地址、路線徽章
 *   RIGHT 欄（140-200px）：ETA 表格（route | time，右對齊，按時間升序）
 *   星號：絕對定位右上角，不佔 grid cell
 *
 *   窄螢幕（<420px）自動 collapse 回單欄。
 *
 * 為什麼分雙欄：原本整卡左對齊，右半邊常空白。靜態資訊放左，
 * 動態到站時刻放右，掃視時一眼就能決策「要不要等車」。
 */
import { Link } from "react-router-dom";
import type { BusStop, StopETA } from "../types";
import { distanceLabel, etaColor, etaLabelKey } from "../lib/format";
import { useT } from "../../i18n";

interface Props {
  stops: BusStop[];
  emptyLabel?: string;
  /** 若提供，右上角顯示收藏 toggle */
  favorites?: { has: (id: string) => boolean; toggle: (id: string) => void };
}

/**
 * TDX Bearing 欄位是英文方位（"E"、"W"、"SW" …）或中文（"東"、"南"）。
 * 統一轉中文顯示。
 */
const BEARING_MAP: Record<string, string> = {
  N: "往北", E: "往東", S: "往南", W: "往西",
  NE: "往東北", SE: "往東南", SW: "往西南", NW: "往西北",
  NNE: "往北北東", ENE: "往東北東", ESE: "往東南東", SSE: "往南南東",
  SSW: "往南南西", WSW: "往西南西", WNW: "往西北西", NNW: "往北北西",
};

function bearingLabel(b?: string): string | null {
  if (!b) return null;
  const key = b.trim().toUpperCase();
  if (BEARING_MAP[key]) return BEARING_MAP[key];
  return b.trim();
}

/** 擷取 StopID 的尾 5 碼，用來區分同名站 */
function shortStopCode(stopUID: string): string {
  const m = stopUID.match(/\d+$/);
  return m ? `#${m[0].slice(-5)}` : "";
}

/**
 * 從 nextETAs 挑「即將到站」的前 N 條（排除 no_service）。
 * 同 routeId 只留一筆（正/反向挑最快），避免同路線重複。
 * 父層 mergeSamePhysicalStops 通常已排好序；此處再 sort 一次做保險。
 */
function pickUpcomingETAs(etas: StopETA[] | undefined, limit = 3): StopETA[] {
  if (!etas || etas.length === 0) return [];
  const bestPerRoute = new Map<string, StopETA>();
  for (const e of etas) {
    if (e.status === "no_service") continue;
    const prev = bestPerRoute.get(e.routeId);
    const prevSec = prev?.etaSeconds ?? Number.POSITIVE_INFINITY;
    const curSec = e.etaSeconds ?? Number.POSITIVE_INFINITY;
    if (!prev || curSec < prevSec) bestPerRoute.set(e.routeId, e);
  }
  return Array.from(bestPerRoute.values())
    .sort((a, b) => (a.etaSeconds ?? 1e9) - (b.etaSeconds ?? 1e9))
    .slice(0, limit);
}

// ──────────────────────────────────────────────────
// CSS（注入一次，多卡共用；含 @media 無法用 inline style 做）
// ──────────────────────────────────────────────────
const CARD_STYLE_ID = "commuter-stop-list-styles";
function ensureCardStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(CARD_STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = CARD_STYLE_ID;
  s.textContent = `
    .csl-card {
      position: relative;
      padding: 12px 14px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 10px;
      transition: background 0.15s;
    }
    .csl-card:hover { background: rgba(255, 255, 255, 0.06); }
    .csl-link {
      display: block;
      color: inherit;
      text-decoration: none;
    }
    .csl-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(140px, 200px);
      column-gap: 14px;
      row-gap: 6px;
      align-items: start;
    }
    /* 窄螢幕退回單欄（手機直立） */
    @media (max-width: 420px) {
      .csl-grid { grid-template-columns: 1fr; }
      .csl-etas { padding-right: 0 !important; }
    }
    .csl-info { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .csl-name-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .csl-rank {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      background: #ffa726;
      color: #0a0a14;
      font-size: 11px;
      font-weight: 700;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      line-height: 1;
    }
    .csl-name {
      font-size: 15px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .csl-bearing {
      flex-shrink: 0;
      font-size: 10px;
      font-family: monospace;
      font-weight: 700;
      letter-spacing: 0.5px;
      padding: 1px 6px;
      background: rgba(100, 170, 255, 0.18);
      border: 1px solid rgba(100, 170, 255, 0.35);
      border-radius: 4px;
      color: #a0c4ff;
    }
    .csl-distance {
      margin-left: auto;
      flex-shrink: 0;
      font-size: 12px;
      font-family: monospace;
      font-variant-numeric: tabular-nums;
      color: rgba(255, 255, 255, 0.55);
    }
    .csl-meta {
      display: flex;
      gap: 6px;
      font-size: 11px;
      color: rgba(255, 255, 255, 0.45);
      font-family: monospace;
      flex-wrap: wrap;
    }
    .csl-meta-code { margin-left: auto; color: rgba(255, 255, 255, 0.25); }
    .csl-addr {
      font-size: 10px;
      color: rgba(255, 255, 255, 0.35);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .csl-route-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 2px;
    }
    .csl-route-badge {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.65);
      white-space: nowrap;
    }
    .csl-route-more {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      color: rgba(255, 255, 255, 0.4);
    }

    /* RIGHT 欄：ETA 表格（route | time） */
    .csl-etas {
      display: grid;
      grid-template-columns: 1fr auto;
      row-gap: 4px;
      column-gap: 10px;
      align-content: start;
      font-size: 12px;
      line-height: 1.3;
    }
    .csl-eta-route {
      font-weight: 700;
      color: rgba(255, 255, 255, 0.82);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .csl-eta-time {
      font-weight: 600;
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .csl-etas-empty {
      grid-column: 1 / -1;
      font-size: 11px;
      color: rgba(255, 255, 255, 0.35);
    }

    /* 收藏星號 — 絕對定位右上 */
    .csl-fav {
      position: absolute;
      top: 8px;
      right: 8px;
      background: transparent;
      border: none;
      font-size: 20px;
      line-height: 1;
      cursor: pointer;
      padding: 6px;
      z-index: 1;
    }
    .csl-fav-on { color: #ffc857; }
    .csl-fav-off { color: rgba(255, 255, 255, 0.3); }
    .csl-fav:hover { color: #ffc857; }
  `;
  document.head.appendChild(s);
}

export function StopList({ stops, emptyLabel, favorites }: Props) {
  const { t } = useT();
  ensureCardStyles();
  const label = emptyLabel ?? t("list.empty");

  if (stops.length === 0) {
    return (
      <div
        style={{
          padding: "24px 16px",
          textAlign: "center",
          color: "rgba(255, 255, 255, 0.4)",
          fontSize: 13,
        }}
      >
        {label}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {stops.map((s, index) => {
        const rank = index + 1;
        const dist = distanceLabel(s.distanceM);
        const isFav = favorites?.has(s.stopId) ?? false;
        const bearing = bearingLabel(s.bearing);
        const locationDetail = [s.city, s.town].filter(Boolean).join(" · ");
        const upcoming = pickUpcomingETAs(s.nextETAs, 3);
        const hasRouteData = s.routes !== undefined;
        const showRouteStrip = hasRouteData && (s.routes?.length ?? 0) > 0;
        const MAX_ROUTE_BADGES = 6;
        const visibleRoutes = s.routes?.slice(0, MAX_ROUTE_BADGES) ?? [];
        const overflowCount = Math.max(
          0,
          (s.routes?.length ?? 0) - MAX_ROUTE_BADGES,
        );

        // ETA 欄要不要預留 favorites 星號空間（避免右上角重疊）
        const etaPaddingRight = favorites ? 28 : 0;

        return (
          <div key={s.stopId} className="csl-card">
            <Link
              to={`/stop/${encodeURIComponent(s.stopId)}`}
              className="csl-link"
            >
              <div className="csl-grid">
                {/* ────── LEFT COLUMN：站身分 + 路線 ────── */}
                <div className="csl-info">
                  {/* rank + 站名 + 方位徽章 + 距離（距離右對齊） */}
                  <div className="csl-name-row">
                    <span
                      className="csl-rank"
                      aria-label={`rank ${rank}`}
                    >
                      {rank}
                    </span>
                    <span className="csl-name">{s.stopNameZh}</span>
                    {bearing && <span className="csl-bearing">{bearing}</span>}
                    {dist && <span className="csl-distance">{dist}</span>}
                  </div>

                  {/* 城市 · 區 · stopCode */}
                  <div className="csl-meta">
                    {locationDetail && <span>{locationDetail}</span>}
                    <span className="csl-meta-code">
                      {shortStopCode(s.stopId)}
                    </span>
                  </div>

                  {/* 地址 */}
                  {s.address && (
                    <div className="csl-addr">📍 {s.address}</div>
                  )}

                  {/* 路線徽章（最多 6，溢出 +N） */}
                  {showRouteStrip && (
                    <div className="csl-route-strip">
                      {visibleRoutes.map((r, i) => (
                        <span
                          key={`${s.stopId}-r-${r.routeId}-${r.direction}-${i}`}
                          className="csl-route-badge"
                        >
                          {r.routeNameZh}
                        </span>
                      ))}
                      {overflowCount > 0 && (
                        <span className="csl-route-more">
                          {t("list.routes_more", { count: overflowCount })}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* ────── RIGHT COLUMN：ETA 表格 ────── */}
                <div
                  className="csl-etas"
                  style={{ paddingRight: etaPaddingRight }}
                >
                  {upcoming.length > 0 ? (
                    upcoming.map((eta) => {
                      const labelKey = etaLabelKey(eta);
                      const color = etaColor(eta);
                      return (
                        <ETARow
                          key={`${s.stopId}-${eta.routeId}-${eta.direction}`}
                          routeName={eta.routeNameZh}
                          time={t(labelKey.key, labelKey.params)}
                          color={color}
                        />
                      );
                    })
                  ) : showRouteStrip ? (
                    <div className="csl-etas-empty">{t("list.no_eta")}</div>
                  ) : null}
                </div>
              </div>
            </Link>

            {favorites && (
              <button
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  favorites.toggle(s.stopId);
                }}
                aria-label={isFav ? t("list.fav.remove") : t("list.fav.add")}
                className={`csl-fav ${isFav ? "csl-fav-on" : "csl-fav-off"}`}
              >
                {isFav ? "★" : "☆"}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** ETA 單列：路線名（左）+ 時間（右、彩色） */
function ETARow({
  routeName,
  time,
  color,
}: {
  routeName: string;
  time: string;
  color: string;
}) {
  return (
    <>
      <span className="csl-eta-route">{routeName}</span>
      <span className="csl-eta-time" style={{ color }}>
        {time}
      </span>
    </>
  );
}

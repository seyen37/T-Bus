/**
 * CommuterMiniMap — 通勤模式內嵌的 Mapbox 地圖。
 *
 * 職責：
 *   - 顯示使用者位置（藍色脈動點）在中心
 *   - 附近站點以橘色 marker 標示實際座標
 *   - marker 點擊 → navigate 到 /stop/:stopId
 *   - hover/tap 顯示 popup（站名 · 方位 · 下一班 ETA）
 *   - 右上角「重新定位」按鈕 flyTo(user)
 *
 * 設計決策：
 *   - 只在「附近模式 + 有站點」時出現（由父層控制 render）
 *   - 高度 280px，mobile 友好
 *   - zoom 15（~500m 視野，符合 PRIMARY_RADIUS_M）
 *   - expanded=true（半徑擴大到 5km）時 fitBounds 包含所有 stops，避免 marker 跑出畫面
 *   - 不用 GeolocateControl：我們已有座標，不需再觸發瀏覽器 geolocation
 */
import { useEffect, useRef } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { useNavigate } from "react-router-dom";
import type { BusStop, StopETA } from "../types";
import { etaLabelKey } from "../lib/format";
import { useT } from "../../i18n";

interface Props {
  user: { lat: number; lon: number };
  stops: BusStop[];
  /** 附近半徑被擴大（5km fallback）時 true，會改用 fitBounds */
  expanded: boolean;
}

const MAP_HEIGHT_PX = 280;
const DEFAULT_ZOOM = 15;
const DARK_STYLE = "mapbox://styles/mapbox/dark-v11";

// 把使用者脈動圓的 CSS 只注入一次（多個 CommuterMiniMap mount 時共用）
const GLOBAL_STYLE_ID = "commuter-mini-map-styles";
function ensureGlobalStyles() {
  if (document.getElementById(GLOBAL_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = GLOBAL_STYLE_ID;
  style.textContent = `
    .cmx-user-dot {
      width: 20px;
      height: 20px;
      border-radius: 50%;
      background: #4aa8ff;
      border: 3px solid #fff;
      box-shadow: 0 0 0 4px rgba(74, 168, 255, 0.25);
      position: relative;
      cursor: default;
    }
    .cmx-user-dot::after {
      content: "";
      position: absolute;
      inset: -6px;
      border-radius: 50%;
      border: 2px solid rgba(74, 168, 255, 0.6);
      animation: cmx-pulse 1.8s ease-out infinite;
    }
    @keyframes cmx-pulse {
      0%   { transform: scale(0.6); opacity: 1; }
      100% { transform: scale(1.8); opacity: 0; }
    }
    .cmx-stop-dot {
      width: 26px;
      height: 26px;
      border-radius: 50%;
      background: #ffa726;
      border: 2px solid #0a0a14;
      box-shadow: 0 0 0 1px rgba(255, 167, 38, 0.7), 0 2px 6px rgba(0, 0, 0, 0.5);
      cursor: pointer;
      transition: transform 0.12s ease-out;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      font-size: 12px;
      font-weight: 700;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      line-height: 1;
      user-select: none;
    }
    .cmx-stop-dot:hover {
      transform: scale(1.25);
      z-index: 10;
    }
    .cmx-popup .mapboxgl-popup-content {
      background: #14141f;
      color: #fff;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 12px;
      border-radius: 8px;
      padding: 8px 10px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .cmx-popup .mapboxgl-popup-tip {
      border-top-color: #14141f !important;
      border-bottom-color: #14141f !important;
    }
    .cmx-popup-title {
      font-weight: 600;
      margin-bottom: 2px;
    }
    .cmx-popup-bearing {
      display: inline-block;
      margin-left: 6px;
      font-size: 10px;
      padding: 1px 5px;
      background: rgba(100, 170, 255, 0.18);
      border: 1px solid rgba(100, 170, 255, 0.35);
      border-radius: 3px;
      color: #a0c4ff;
      font-family: monospace;
    }
    .cmx-popup-eta {
      font-size: 11px;
      color: rgba(255, 255, 255, 0.7);
      margin-top: 3px;
    }
    .cmx-popup-eta-hint {
      font-size: 10px;
      color: rgba(255, 255, 255, 0.35);
      margin-top: 3px;
    }
    .cmx-relocate {
      position: absolute;
      top: 10px;
      right: 10px;
      z-index: 2;
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: rgba(20, 20, 31, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #fff;
      font-size: 16px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
    }
    .cmx-relocate:hover {
      background: rgba(40, 40, 60, 0.92);
    }
  `;
  document.head.appendChild(style);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 挑最近的非「未發車」ETA 作為 popup 預覽 */
function pickTopETA(stop: BusStop): StopETA | null {
  const etas = stop.nextETAs;
  if (!etas || etas.length === 0) return null;
  for (const e of etas) {
    if (e.status === "no_service") continue;
    return e;
  }
  return null;
}

function etaColorFor(eta: StopETA): string {
  if (eta.status === "arriving" || eta.status === "last_trip") return "#ff6b6b";
  if (eta.status === "approaching") return "#ffa726";
  return "#4caf50";
}

export function CommuterMiniMap({ user, stops, expanded }: Props) {
  const { t } = useT();
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const userMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const stopMarkersRef = useRef<mapboxgl.Marker[]>([]);
  const readyRef = useRef(false);
  // 用 ref 保存最新 navigate / t / stops，避免 marker closure 拿到舊值
  const navigateRef = useRef(navigate);
  const tRef = useRef(t);
  navigateRef.current = navigate;
  tRef.current = t;

  // ── init map once
  useEffect(() => {
    if (!containerRef.current) return;
    ensureGlobalStyles();

    if (!mapboxgl.accessToken) {
      mapboxgl.accessToken = import.meta.env.VITE_MAPBOX_TOKEN ?? "";
    }

    const map = new mapboxgl.Map({
      container: containerRef.current,
      style: DARK_STYLE,
      center: [user.lon, user.lat],
      zoom: DEFAULT_ZOOM,
      attributionControl: false,
      // mobile 友好：禁用旋轉，保留雙指縮放
      pitchWithRotate: false,
      dragRotate: false,
    });
    map.addControl(new mapboxgl.AttributionControl({ compact: true }), "bottom-right");
    mapRef.current = map;

    map.on("load", () => {
      readyRef.current = true;
    });

    return () => {
      readyRef.current = false;
      stopMarkersRef.current.forEach((m) => m.remove());
      stopMarkersRef.current = [];
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // 只 init 一次 — 後續座標變動由另外的 effect 處理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── user marker + flyTo when user pos changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!userMarkerRef.current) {
      const el = document.createElement("div");
      el.className = "cmx-user-dot";
      userMarkerRef.current = new mapboxgl.Marker({ element: el, anchor: "center" })
        .setLngLat([user.lon, user.lat])
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat([user.lon, user.lat]);
    }
    // flyTo 使用者新位置（初始化時已 center，不會重抖）
    map.easeTo({ center: [user.lon, user.lat], zoom: DEFAULT_ZOOM, duration: 600 });
  }, [user.lat, user.lon]);

  // ── stop markers: rebuild when stops change
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // 清舊
    for (const m of stopMarkersRef.current) m.remove();
    stopMarkersRef.current = [];

    // 建新（帶 rank 數字，跟 StopList 的排序對應）
    stops.forEach((stop, index) => {
      const rank = index + 1;
      const el = document.createElement("div");
      el.className = "cmx-stop-dot";
      el.textContent = String(rank);
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", `${rank}. ${stop.stopNameZh}`);
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        navigateRef.current(`/stop/${encodeURIComponent(stop.stopId)}`);
      });

      const popup = buildPopup(stop, rank, tRef.current);

      const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
        .setLngLat([stop.lon, stop.lat])
        .setPopup(popup)
        .addTo(map);

      stopMarkersRef.current.push(marker);
    });

    // 若擴大半徑，改用 fitBounds 確保 marker 都可見
    if (expanded && stops.length > 0) {
      const bounds = new mapboxgl.LngLatBounds();
      bounds.extend([user.lon, user.lat]);
      for (const s of stops) bounds.extend([s.lon, s.lat]);
      map.fitBounds(bounds, { padding: 40, duration: 700, maxZoom: 15 });
    }
  }, [stops, expanded, user.lat, user.lon]);

  const handleRelocate = () => {
    const map = mapRef.current;
    if (!map) return;
    map.flyTo({ center: [user.lon, user.lat], zoom: DEFAULT_ZOOM, duration: 700 });
  };

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: MAP_HEIGHT_PX,
        borderRadius: 12,
        overflow: "hidden",
        border: "1px solid rgba(255, 255, 255, 0.08)",
      }}
    >
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />
      <button
        type="button"
        className="cmx-relocate"
        aria-label={t("map.relocate")}
        title={t("map.relocate")}
        onClick={handleRelocate}
      >
        ⊕
      </button>
    </div>
  );
}

// ──────────────────────────────────────────────────
// Popup construction (HTML string, i18n 在這裡 resolve)
// ──────────────────────────────────────────────────
function buildPopup(
  stop: BusStop,
  rank: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): mapboxgl.Popup {
  const title = escapeHtml(stop.stopNameZh);
  const bearing = stop.bearing ? escapeHtml(stop.bearing) : null;
  const rankBadge = `<span style="
    display:inline-flex;
    align-items:center;
    justify-content:center;
    width:18px;
    height:18px;
    border-radius:50%;
    background:#ffa726;
    color:#0a0a14;
    font-size:10px;
    font-weight:700;
    margin-right:6px;
    vertical-align:middle;
  ">${rank}</span>`;

  const top = pickTopETA(stop);
  let etaHtml = "";
  if (top) {
    const labelParts = etaLabelKey(top);
    const label = t(labelParts.key, labelParts.params);
    const color = etaColorFor(top);
    etaHtml = `<div class="cmx-popup-eta">
      <strong style="color:#fff">${escapeHtml(top.routeNameZh)}</strong>
      <span style="color:${color};font-weight:600;margin-left:6px">${escapeHtml(label)}</span>
    </div>`;
  } else if (stop.routes && stop.routes.length > 0) {
    etaHtml = `<div class="cmx-popup-eta-hint">${escapeHtml(
      t("list.no_eta"),
    )}</div>`;
  }

  const routeCount = stop.routes?.length ?? 0;
  const countHtml =
    routeCount > 0
      ? `<div class="cmx-popup-eta-hint">${escapeHtml(
          t("detail.routes_count", { count: routeCount }),
        )}</div>`
      : "";

  const html = `
    <div>
      <div class="cmx-popup-title">
        ${rankBadge}${title}
        ${bearing ? `<span class="cmx-popup-bearing">${bearing}</span>` : ""}
      </div>
      ${etaHtml}
      ${countHtml}
    </div>
  `;

  return new mapboxgl.Popup({
    className: "cmx-popup",
    closeButton: false,
    offset: 14,
    maxWidth: "240px",
  }).setHTML(html);
}

/**
 * ModeEntryButton — 視覺化首頁的「進入通勤模式」floating 按鈕。
 *
 * 設計：
 * - 右下角 floating，z-index 10000 蓋過所有既有 UI，包括 LoadingScreen (9999)
 *   這樣即使視覺化資料在 loading（或卡住），使用者也能直接切到通勤模式
 * - 點擊 navigate("/commuter")
 * - 以實底藍 + 公車 emoji 呈現，尺寸足以在所有畫面一眼看到
 *
 * 零侵入：不需要修改 App.tsx。透過 AppRouter 在同層 render。
 *
 * 已知 z-index 盤點（修正版）：
 *   LoadingScreen: 9999 | InfoModal: 100 | AirportSelector: 100
 *   MobileBottomSheet: 30 | TimelineControls: 10
 *   本元件: 10000（刻意最高）
 */
import { useNavigate } from "react-router-dom";

export function ModeEntryButton() {
  const navigate = useNavigate();

  return (
    <button
      onClick={() => navigate("/commuter")}
      aria-label="切換到通勤模式"
      style={{
        position: "fixed",
        right: 20,
        bottom: 20,
        zIndex: 10000,
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "14px 20px",
        fontSize: 14,
        fontWeight: 700,
        fontFamily: "monospace",
        letterSpacing: 1,
        color: "#fff",
        background: "rgb(80, 140, 255)",
        border: "2px solid rgba(255, 255, 255, 0.9)",
        borderRadius: 999,
        cursor: "pointer",
        boxShadow: "0 6px 20px rgba(80, 140, 255, 0.6), 0 2px 8px rgba(0, 0, 0, 0.4)",
      }}
    >
      <span style={{ fontSize: 20, lineHeight: 1 }}>🚌</span>
      <span>通勤模式</span>
    </button>
  );
}

/**
 * T-Bus App — 台灣公車即時查詢主應用
 *
 * 路由：
 *   /                     → CommuterHome（搜尋 + 附近 + 最愛）
 *   /stop/:stopId         → StopDetailPage（即時 ETA）
 *
 * 拿掉 mini-taiwan-pulse 版本的 /commuter/* nested + 「切回 3D」按鈕。
 */
import { Route, Routes } from "react-router-dom";
import { CommuterTopBar } from "./commuter/components/CommuterTopBar";
import { CommuterHome } from "./commuter/pages/CommuterHome";
import { StopDetailPage } from "./commuter/pages/StopDetailPage";
import { I18nProvider } from "./i18n";

export function App() {
  return (
    <I18nProvider>
      <div
        style={{
          minHeight: "100vh",
          background: "#0a0a14",
          color: "#fff",
          fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
        }}
      >
        <CommuterTopBar />
        <main
          style={{
            maxWidth: 640,
            margin: "0 auto",
            padding: "16px 16px 48px",
          }}
        >
          <Routes>
            <Route index element={<CommuterHome />} />
            <Route path="/stop/:stopId" element={<StopDetailPage />} />
          </Routes>
        </main>
      </div>
    </I18nProvider>
  );
}

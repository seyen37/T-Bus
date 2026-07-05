/**
 * CommuterTopBar — T-Bus 頂欄。
 *
 * - 左：🚌 + 標題 + 副標題（i18n）
 * - 右：語言切換（zh-TW ⇄ en）
 *
 * 從 mini-taiwan-pulse 版本移除「切回 3D 視覺化」按鈕（T-Bus 是獨立 single-mode app）。
 */
import { useT } from "../../i18n";

export function CommuterTopBar() {
  const { t, locale, setLocale } = useT();

  return (
    <header
      style={{
        position: "sticky",
        top: 0,
        zIndex: 20,
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "12px 16px",
        paddingTop: "calc(12px + env(safe-area-inset-top, 0px))",
        background: "rgba(10, 10, 20, 0.85)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
        color: "#fff",
        fontFamily: "monospace",
      }}
    >
      <span style={{ fontSize: 18, lineHeight: 1 }}>🚌</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: 1 }}>
          {t("topbar.title")}
        </div>
        <div
          style={{
            fontSize: 11,
            color: "rgba(255, 255, 255, 0.45)",
            letterSpacing: 0.5,
            marginTop: 2,
          }}
        >
          {t("topbar.subtitle")}
        </div>
      </div>

      {/* Language switcher：點擊在 zh-TW / en 之間切換 */}
      <button
        onClick={() => setLocale(locale === "zh-TW" ? "en" : "zh-TW")}
        aria-label={`Switch language (current: ${locale})`}
        style={{
          padding: "6px 10px",
          fontSize: 11,
          fontFamily: "monospace",
          fontWeight: 700,
          letterSpacing: 1,
          color: "#fff",
          background: "rgba(255, 255, 255, 0.06)",
          border: "1px solid rgba(255, 255, 255, 0.12)",
          borderRadius: 6,
          cursor: "pointer",
          minWidth: 36,
        }}
      >
        {t("topbar.lang_switch")}
      </button>
    </header>
  );
}

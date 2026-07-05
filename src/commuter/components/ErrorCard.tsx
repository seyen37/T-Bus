/**
 * ErrorCard — 通勤模式共用錯誤顯示。
 *
 * 依錯誤類型（NetworkError / ApiError / 一般 Error）自動選用 icon 與訊息。
 * 若提供 onRetry 會顯示「重試」按鈕。
 */
import { ApiError, NetworkError } from "../data/tdxClient";
import { useT } from "../../i18n";

interface Props {
  error: unknown;
  onRetry?: () => void;
  /** 主要文案前綴，例如「載入站點失敗」 */
  context?: string;
}

interface Display {
  icon: string;
  titleKey: string;
  hint: string;
}

function pickDisplay(error: unknown): Display {
  if (error instanceof NetworkError) {
    return { icon: "🔌", titleKey: "error.network.title", hint: error.message };
  }
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return { icon: "🔍", titleKey: "error.notfound.title", hint: error.message };
    }
    if (error.status >= 500) {
      return {
        icon: "⚠️",
        titleKey: "error.server.title",
        hint: `HTTP ${error.status} · ${error.message}`,
      };
    }
    return {
      icon: "⚠️",
      titleKey: "error.unknown.title",
      hint: `HTTP ${error.status} · ${error.message}`,
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  return { icon: "⚠️", titleKey: "error.unknown.title", hint: msg };
}

export function ErrorCard({ error, onRetry, context }: Props) {
  const { t } = useT();
  const { icon, titleKey, hint } = pickDisplay(error);
  const title = t(titleKey);

  return (
    <div
      role="alert"
      style={{
        display: "flex",
        gap: 12,
        padding: "14px 16px",
        background: "rgba(255, 107, 107, 0.08)",
        border: "1px solid rgba(255, 107, 107, 0.25)",
        borderRadius: 10,
      }}
    >
      <span style={{ fontSize: 22, lineHeight: 1 }}>{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: "#ff9a9a" }}>
          {context ? `${context}：${title}` : title}
        </div>
        <div
          style={{
            fontSize: 12,
            color: "rgba(255, 255, 255, 0.55)",
            marginTop: 4,
            lineHeight: 1.5,
            wordBreak: "break-word",
          }}
        >
          {hint}
        </div>
        {onRetry && (
          <button
            onClick={onRetry}
            style={{
              marginTop: 10,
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
            {t("error.retry")}
          </button>
        )}
      </div>
    </div>
  );
}

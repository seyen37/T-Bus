/**
 * StopSearchBar — 站點關鍵字搜尋列。
 *
 * - debounce 300ms 避免打字過程每個鍵都打 API
 * - 清空時不送請求
 * - 父元件負責 render 搜尋結果（本元件只負責 input + fire onResults）
 */
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { BusStop } from "../types";
import { searchStops } from "../data/tdxClient";
import { useT } from "../../i18n";

interface Props {
  onResults: (stops: BusStop[], query: string) => void;
  placeholder?: string;
  /** 搜尋列右側的 slot — 放置 LocationChip 或其他 inline 操作 */
  rightSlot?: ReactNode;
}

export function StopSearchBar({ onResults, placeholder, rightSlot }: Props) {
  const { t } = useT();
  const effectivePlaceholder = placeholder ?? t("search.placeholder");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const acRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const trimmed = q.trim();
    if (trimmed.length === 0) {
      onResults([], "");
      setLoading(false);
      return;
    }

    const timer = window.setTimeout(() => {
      acRef.current?.abort();
      const ac = new AbortController();
      acRef.current = ac;
      setLoading(true);
      searchStops(trimmed, ac.signal)
        .then((res) => {
          if (ac.signal.aborted) return;
          onResults(res.stops, trimmed);
        })
        .catch(() => {
          if (ac.signal.aborted) return;
          onResults([], trimmed);
        })
        .finally(() => {
          if (!ac.signal.aborted) setLoading(false);
        });
    }, 300);

    return () => {
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "stretch",
        gap: 8,
        minWidth: 0,
      }}
    >
      <div
        style={{
          position: "relative",
          flex: 1,
          minWidth: 0,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "10px 14px",
          background: "rgba(255, 255, 255, 0.06)",
          border: "1px solid rgba(255, 255, 255, 0.12)",
          borderRadius: 10,
        }}
      >
        <span style={{ fontSize: 16, lineHeight: 1, opacity: 0.7 }}>🔍</span>
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={effectivePlaceholder}
          aria-label={effectivePlaceholder}
          style={{
            flex: 1,
            minWidth: 0,
            background: "transparent",
            border: "none",
            outline: "none",
            color: "#fff",
            fontSize: 14,
            fontFamily: "inherit",
          }}
        />
        {q.length > 0 && (
          <button
            onClick={() => setQ("")}
            aria-label={t("search.clear")}
            style={{
              background: "transparent",
              border: "none",
              color: "rgba(255, 255, 255, 0.5)",
              fontSize: 18,
              cursor: "pointer",
              padding: 0,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        )}
        {loading && (
          <span
            style={{
              fontSize: 11,
              fontFamily: "monospace",
              color: "rgba(255, 255, 255, 0.4)",
            }}
          >
            …
          </span>
        )}
      </div>
      {rightSlot}
    </div>
  );
}

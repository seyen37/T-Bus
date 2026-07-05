/**
 * useFavorites — 收藏站點管理（localStorage）。
 *
 * Schema：{ stopIds: string[], version: 1 }
 * 刻意用 object wrapper 方便未來加欄位（例如排序、標籤）時 migration。
 *
 * 跨分頁同步：listen storage event 讓多分頁保持一致。
 */
import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "commuter.favorites.v1";

interface Stored {
  stopIds: string[];
  version: 1;
}

function read(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Stored;
    if (parsed.version === 1 && Array.isArray(parsed.stopIds)) {
      return parsed.stopIds.filter((x): x is string => typeof x === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function write(stopIds: string[]): void {
  const payload: Stored = { stopIds, version: 1 };
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
}

export function useFavorites() {
  const [stopIds, setStopIds] = useState<string[]>(() => read());

  // 跨分頁同步
  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) setStopIds(read());
    };
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  }, []);

  const add = useCallback((stopId: string) => {
    setStopIds((prev) => {
      if (prev.includes(stopId)) return prev;
      const next = [...prev, stopId];
      write(next);
      return next;
    });
  }, []);

  const remove = useCallback((stopId: string) => {
    setStopIds((prev) => {
      if (!prev.includes(stopId)) return prev;
      const next = prev.filter((id) => id !== stopId);
      write(next);
      return next;
    });
  }, []);

  const toggle = useCallback((stopId: string) => {
    setStopIds((prev) => {
      const next = prev.includes(stopId) ? prev.filter((id) => id !== stopId) : [...prev, stopId];
      write(next);
      return next;
    });
  }, []);

  const has = useCallback((stopId: string) => stopIds.includes(stopId), [stopIds]);

  return { stopIds, add, remove, toggle, has };
}

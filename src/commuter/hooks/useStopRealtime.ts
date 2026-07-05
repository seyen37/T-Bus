/**
 * useStopRealtime — 持續 poll 單站 ETA。
 *
 * 設計：
 * - 進入畫面立即打一次
 * - 之後每 POLL_INTERVAL_MS 刷新
 * - 分頁隱藏時（document.hidden）暫停 poll，節省 TDX 配額 + 手機電量
 * - unmount 或 stopId 改變時取消 in-flight request
 * - 暴露 retry() 供 UI 在錯誤狀態下手動重試
 */
import { useCallback, useEffect, useState } from "react";
import type { StopETA } from "../types";
import { getETAForStop } from "../data/tdxClient";

const POLL_INTERVAL_MS = 10_000;

interface RealtimeState {
  loading: boolean;
  etas: StopETA[];
  fetchedAt: string | null;
  error: unknown | null;
}

export function useStopRealtime(stopId: string | null): RealtimeState & { retry: () => void } {
  const [state, setState] = useState<RealtimeState>({
    loading: false,
    etas: [],
    fetchedAt: null,
    error: null,
  });
  const [version, setVersion] = useState(0);

  const retry = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!stopId) {
      setState({ loading: false, etas: [], fetchedAt: null, error: null });
      return;
    }

    let cancelled = false;
    const ac = new AbortController();

    async function tick() {
      if (cancelled || document.hidden) return;
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const res = await getETAForStop(stopId!, ac.signal);
        if (cancelled) return;
        setState({ loading: false, etas: res.etas, fetchedAt: res.fetchedAt, error: null });
      } catch (err: unknown) {
        if (cancelled || ac.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((s) => ({ ...s, loading: false, error: err }));
      }
    }

    void tick();
    const id = window.setInterval(() => void tick(), POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      ac.abort();
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [stopId, version]);

  return { ...state, retry };
}

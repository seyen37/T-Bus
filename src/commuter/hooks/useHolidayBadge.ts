/**
 * useHolidayBadge — 通勤模式專用：偵測「今天」是不是國定假日 / 週末。
 *
 * 為什麼用 hook 而不是直接呼叫工具函式：
 *   - 跨日切換需要重新算（午夜剛過時）
 *   - 暴露 React-friendly 介面方便 UI 條件渲染
 */
import { useEffect, useState } from "react";
import { getHoliday, isWeekend, type TaiwanHoliday } from "../../lib/taiwanHolidays";

export interface HolidayBadgeState {
  isHoliday: boolean;
  isWeekend: boolean;
  holiday: TaiwanHoliday | null;
}

function compute(): HolidayBadgeState {
  const now = new Date();
  const holiday = getHoliday(now);
  return {
    isHoliday: holiday !== null,
    isWeekend: isWeekend(now),
    holiday,
  };
}

export function useHolidayBadge(): HolidayBadgeState {
  const [state, setState] = useState<HolidayBadgeState>(() => compute());

  // 每分鐘重新計算一次（跨日時自動更新）
  useEffect(() => {
    const id = window.setInterval(() => setState(compute()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  return state;
}

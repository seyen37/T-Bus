/**
 * i18n — 輕量翻譯 Context（不依賴 i18next 等套件）。
 *
 * API：
 *   <I18nProvider>...</I18nProvider>     // 包在通勤模式根層
 *   const { t, locale, setLocale } = useT()
 *   t("greeting", { name: "Sam" })       // "Hello, Sam"
 *
 * 偵測順序：
 *   1. localStorage commuter.locale
 *   2. navigator.language（zh* → zh-TW、否則 en）
 *   3. 預設 zh-TW
 *
 * Fallback：找不到 key → 回傳 key 字串本身（dev 期間方便看哪個沒翻）
 *           找不到 locale → 用 zh-TW
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { dictionaries, type Locale } from "./dictionaries";

const STORAGE_KEY = "commuter.locale";
const SUPPORTED: Locale[] = ["zh-TW", "en"];

function detectInitialLocale(): Locale {
  if (typeof window === "undefined") return "zh-TW";
  const saved = window.localStorage.getItem(STORAGE_KEY);
  if (saved && (SUPPORTED as string[]).includes(saved)) return saved as Locale;
  const nav = (window.navigator?.language ?? "zh-TW").toLowerCase();
  return nav.startsWith("zh") ? "zh-TW" : "en";
}

function format(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    return key in params ? String(params[key]) : `{${key}}`;
  });
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (loc: Locale) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => detectInitialLocale());

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      // 忽略無 localStorage 環境（私密瀏覽 / 老瀏覽器）
    }
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((loc: Locale) => setLocaleState(loc), []);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>): string => {
      const dict = dictionaries[locale] ?? dictionaries["zh-TW"];
      const tmpl = dict[key] ?? dictionaries["zh-TW"][key] ?? key;
      return format(tmpl, params);
    },
    [locale],
  );

  const value = useMemo<I18nContextValue>(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    // 沒包 Provider 時 fallback：給個最簡 default，避免崩
    return {
      locale: "zh-TW",
      setLocale: () => {},
      t: (key, params) => format(dictionaries["zh-TW"][key] ?? key, params),
    };
  }
  return ctx;
}

export type { Locale };

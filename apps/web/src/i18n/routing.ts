export const locales = ["en", "hi", "ar", "es", "zh", "fr", "pt-BR"] as const;
export type AppLocale = (typeof locales)[number];
export const defaultLocale: AppLocale = "en";

export const localeLabels: Record<AppLocale, string> = {
  en: "English",
  hi: "हिन्दी",
  ar: "العربية",
  es: "Español",
  zh: "中文",
  fr: "Français",
  "pt-BR": "Português (Brasil)",
};

export const rtlLocales = new Set<AppLocale>(["ar"]);

export function isLocale(value: string | undefined | null): value is AppLocale {
  return Boolean(value) && (locales as readonly string[]).includes(value as string);
}

const LOCALE_STORAGE_KEY = "atlas_locale";

export function rememberLocale(locale: AppLocale): void {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // private mode: the URL still carries the locale
  }
}

/** Last chosen locale, else the browser's languages, else English. */
export function preferredLocale(): AppLocale {
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // ignore
  }
  const wanted = typeof navigator === "undefined" ? [] : [...navigator.languages];
  for (const language of wanted) {
    if (isLocale(language)) return language;
    const base = language.split("-")[0];
    if (base === "pt") return "pt-BR";
    if (isLocale(base)) return base;
  }
  return defaultLocale;
}

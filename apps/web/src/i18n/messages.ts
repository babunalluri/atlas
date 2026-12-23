import { mergeMessages } from "@/i18n/merge-messages";
import type { AppLocale } from "@/i18n/routing";

type Messages = Record<string, unknown>;

const files = import.meta.glob<{ default: Messages }>("../../messages/*.json");
const cache = new Map<AppLocale, Promise<Messages>>();

async function read(locale: string): Promise<Messages> {
  const load = files[`../../messages/${locale}.json`];
  if (!load) throw new Error(`No messages for ${locale}`);
  return (await load()).default;
}

/** Messages for a locale, with English filling any gaps. Cached per locale. */
export function loadMessages(locale: AppLocale): Promise<Messages> {
  let pending = cache.get(locale);
  if (!pending) {
    pending =
      locale === "en"
        ? read("en")
        : Promise.all([read("en"), read(locale)]).then(([en, own]) => mergeMessages(en, own));
    cache.set(locale, pending);
  }
  return pending;
}

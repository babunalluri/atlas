import { use, useEffect } from "react";
import { IntlProvider } from "use-intl";

import { SignInModalProvider } from "@/components/auth/SignInModalProvider";
import { LocaleHtmlAttributes } from "@/components/i18n/LocaleHtmlAttributes";
import { SupportBanner } from "@/components/support-mode/SupportBanner";
import { loadMessages } from "@/i18n/messages";
import { isLocale, rememberLocale } from "@/i18n/routing";
import { notFound, type LayoutProps } from "@/lib/router";

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export default function LocaleLayout({ children, params }: LayoutProps<{ locale: string }>) {
  const raw = params.locale;
  if (!isLocale(raw)) notFound();
  const locale = raw;
  const messages = use(loadMessages(locale));

  useEffect(() => {
    rememberLocale(locale);
  }, [locale]);

  return (
    <IntlProvider locale={locale} messages={messages} timeZone={timeZone}>
      <LocaleHtmlAttributes />
      <SignInModalProvider>{children}</SignInModalProvider>
      <SupportBanner locale={locale} />
    </IntlProvider>
  );
}

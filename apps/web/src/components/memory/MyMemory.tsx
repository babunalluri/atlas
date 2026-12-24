import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";

import { Badge } from "@/components/ui/Badge";
import { CloseIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { forgetMyFact, listMyMemory, type MyFact } from "@/lib/api/memory";
import { useAgentOsToken } from "@/lib/auth/token";

/** Facts memory groups keep about the signed-in person, and a way to make them forget any. */
export function MyMemory() {
  const t = useTranslations("common.memory");
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState<MyFact[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await listMyMemory(await getAccessToken()));
    } catch (reason) {
      setError(formatApiError(reason, t("loadFailed")));
    }
  }, [getAccessToken, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function forget(row: MyFact) {
    setBusy(row.id);
    setError(null);
    try {
      await forgetMyFact(await getAccessToken(), row.id);
      setRows((current) => (current ?? []).filter((item) => item.id !== row.id));
    } catch (reason) {
      setError(formatApiError(reason, t("forgetFailed")));
    } finally {
      setBusy(null);
    }
  }

  if (rows === null && !error) return <p className="text-sm text-slate-muted">{t("loading")}</p>;

  return (
    <div className="space-y-2">
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {rows && rows.length === 0 ? <p className="text-sm text-slate-muted">{t("none")}</p> : null}
      {rows && rows.length ? (
        <ul className="space-y-1.5" aria-label={t("title")}>
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-2 rounded-lg border border-line px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm">{row.fact}</p>
                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-muted">
                  <span>{row.source_name ? t("from", { name: row.source_name, group: row.group_name }) : row.group_name}</span>
                  {row.share_status === "requested" ? (
                    <Badge tone="warning" uppercase={false}>
                      {t("waiting")}
                    </Badge>
                  ) : null}
                </p>
              </div>
              <button
                type="button"
                className="rounded-full p-1 text-slate-muted hover:bg-mist hover:text-ink"
                aria-label={t("forgetFact", { fact: row.fact })}
                disabled={busy === row.id}
                onClick={() => void forget(row)}
              >
                <CloseIcon />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

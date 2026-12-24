import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CloseIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  forgetFact,
  forgetImpression,
  listMyImpressions,
  type ImpressionDetail,
} from "@/lib/api/impressions";
import { useAgentOsToken } from "@/lib/auth/token";

/** What agents and teams remember about the signed-in person, and a way to make them forget. */
export function MyImpressions() {
  const t = useTranslations("common.impressions");
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState<ImpressionDetail[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await listMyImpressions(await getAccessToken()));
    } catch (reason) {
      setError(formatApiError(reason, t("loadFailed")));
    }
  }, [getAccessToken, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function forget(row: ImpressionDetail) {
    if (!window.confirm(t("confirmForget", { name: row.target_name ?? "" }))) return;
    setBusy(row.id);
    setError(null);
    try {
      await forgetImpression(await getAccessToken(), row.id);
      setRows((current) => (current ?? []).filter((item) => item.id !== row.id));
    } catch (reason) {
      setError(formatApiError(reason, t("forgetFailed")));
    } finally {
      setBusy(null);
    }
  }

  async function dropFact(row: ImpressionDetail, factId: string) {
    setBusy(factId);
    setError(null);
    try {
      await forgetFact(await getAccessToken(), row.id, factId);
      setRows((current) =>
        (current ?? []).map((item) =>
          item.id === row.id ? { ...item, facts: item.facts.filter((fact) => fact.id !== factId) } : item,
        ),
      );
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
      {(rows ?? []).map((row) => (
        <article key={row.id} className="rounded-lg border border-line px-3 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Badge tone="neutral">{row.target_type === "agent" ? t("agent") : t("team")}</Badge>
              <p className="truncate text-sm font-medium">{row.target_name ?? t("deleted")}</p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy === row.id}
              onClick={() => void forget(row)}
            >
              {t("forget")}
            </Button>
          </div>
          {row.impression ? <p className="mt-1.5 text-sm">{row.impression}</p> : null}
          {row.feedback ? (
            <p className="mt-1 text-xs text-slate-muted">
              {t("feedback")}: {row.feedback}
            </p>
          ) : null}
          {row.facts.length ? (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={t("facts")}>
              {row.facts.map((fact) => (
                <li
                  key={fact.id}
                  className="flex items-center gap-1 rounded-full border border-line bg-raised px-2.5 py-0.5 text-xs"
                >
                  <span>{fact.fact}</span>
                  <button
                    type="button"
                    className="rounded-full p-0.5 text-slate-muted hover:bg-mist hover:text-ink"
                    aria-label={t("forgetFact", { fact: fact.fact })}
                    disabled={busy === fact.id}
                    onClick={() => void dropFact(row, fact.id)}
                  >
                    <CloseIcon />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </article>
      ))}
    </div>
  );
}

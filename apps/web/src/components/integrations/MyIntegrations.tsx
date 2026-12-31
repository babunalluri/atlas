import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import {
  CONNECT_PARAMS,
  connectIntegration,
  connectResult,
  disconnectIntegration,
  getMyIntegrations,
  type MyIntegration,
} from "@/lib/api/integrations";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

/** A person's own connected apps: connect, reconnect and disconnect. */
export function MyIntegrations({ tenantSlug }: { tenantSlug: string }) {
  const t = useTranslations("common.integrations");
  const locale = useLocale();
  const { getAccessToken } = useAgentOsToken();
  const [items, setItems] = useState<MyIntegration[] | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await getMyIntegrations(await getAccessToken())).items);
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, t("loadFailed")));
    }
  }, [getAccessToken, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Back from the provider: say how it went once, then tidy the address bar.
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = connectResult(url.searchParams);
    if (!result) return;
    setNotice({ ok: result.ok, text: t(`result.${result.reason}`) });
    for (const name of CONNECT_PARAMS) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, "", url);
  }, [t]);

  async function connect(item: MyIntegration) {
    const instanceId = choice[item.key] ?? item.options.find((option) => option.ready)?.instance_id;
    setBusy(item.key);
    setError(null);
    try {
      const url = await connectIntegration(await getAccessToken(), item.key, {
        instanceId,
        returnTo: `/${locale}/t/${tenantSlug}/settings`,
      });
      window.location.assign(url);
    } catch (reason) {
      setError(formatApiError(reason, t("connectFailed")));
      setBusy(null);
    }
  }

  async function disconnect(item: MyIntegration, id: string, account: string) {
    if (!window.confirm(t("confirmDisconnect", { account, app: item.name }))) return;
    setBusy(id);
    try {
      await disconnectIntegration(await getAccessToken(), id);
      setNotice({ ok: true, text: t("disconnected") });
      await load();
    } catch (reason) {
      setError(formatApiError(reason, t("disconnectFailed")));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      {notice ? (
        <p
          role="status"
          className={
            notice.ok
              ? "rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm"
              : "rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-sm"
          }
        >
          {notice.text}
        </p>
      ) : null}
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {items === null ? (
        <p className="text-sm text-slate-muted">{t("loading")}</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-slate-muted">{t("none")}</p>
      ) : (
        <ul className="space-y-3">
          {items.map((item) => {
            const ready = item.options.filter((option) => option.ready);
            const picked = choice[item.key] ?? ready[0]?.instance_id ?? "";
            return (
              <li key={item.key} className="rounded-lg border border-line p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{item.name}</p>
                    <p className="text-xs text-slate-muted">{item.description}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {item.options.length > 1 ? (
                      <div className="w-44">
                        <Select
                          aria-label={t("connectWith", { app: item.name })}
                          value={picked}
                          onChange={(event) =>
                            setChoice((current) => ({ ...current, [item.key]: event.target.value }))
                          }
                        >
                          {item.options.map((option) => (
                            <option
                              key={option.instance_id || "default"}
                              value={option.instance_id}
                              disabled={!option.ready}
                            >
                              {option.instance_id ? option.name : t("default")}
                            </option>
                          ))}
                        </Select>
                      </div>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={busy !== null || ready.length === 0}
                      onClick={() => void connect(item)}
                    >
                      {busy === item.key ? t("opening") : t("connect")}
                    </Button>
                  </div>
                </div>
                {ready.length === 0 ? (
                  <p className="mt-2 text-xs text-amber">{t("notReady")}</p>
                ) : null}
                {item.connections.length > 0 ? (
                  <ul className="mt-3 divide-y divide-line/70 rounded-md border border-line/70">
                    {item.connections.map((connection) => (
                      <li
                        key={connection.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium">{connection.account_label}</p>
                          <p className="text-xs text-slate-muted">
                            {connection.instance_id ? connection.instance_name : t("default")} ·{" "}
                            {connection.last_used_at
                              ? t("lastUsed", { when: formatRelative(connection.last_used_at) })
                              : t("notUsed")}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge tone={connection.status === "active" ? "success" : "warning"}>
                            {connection.status === "active" ? t("connected") : t("needsReconnect")}
                          </Badge>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() =>
                              void disconnect(item, connection.id, connection.account_label)
                            }
                          >
                            {t("disconnect")}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="mt-2 text-xs text-slate-muted">
                  {t("tools", { tools: item.tools.map((tool) => tool.name).join(", ") })}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

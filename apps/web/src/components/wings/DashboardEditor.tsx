import { useEffect, useMemo, useRef, useState } from "react";

import { useRouter } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { BackLink } from "@/components/ui/BackLink";
import { Button } from "@/components/ui/Button";
import { FieldError, Input, Label, Select } from "@/components/ui/Field";
import { HistoryIcon, RefreshIcon, SaveIcon, UploadIcon } from "@/components/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { WingDashboardFrame } from "@/components/wings/WingDashboardFrame";
import { formatBytes } from "@/components/wings/WingEditor";
import { formatApiError } from "@/lib/agentos/client";
import {
  DASHBOARD_ICONS,
  createWingDashboard,
  getDashboardVersion,
  listDashboardVersions,
  restoreDashboardVersion,
  updateWingDashboard,
  type Dashboard,
  type DashboardIcon,
  type DashboardTarget,
  type DashboardTargetType,
  type DashboardVersion,
  type DashboardVersionDetail,
  type WingDetail,
} from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { STARTER_DASHBOARD } from "@/lib/wings/bridge";
import { formatRelative } from "@/lib/utils";

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_TARGETS = 50;

const GROUPS: Array<{ type: DashboardTargetType; label: string; hint: string }> = [
  { type: "team", label: "Teams", hint: "atlas.runTeam(slug, message)" },
  { type: "workflow", label: "Workflows", hint: "atlas.runWorkflow(slug, message)" },
  { type: "agent", label: "Agents", hint: "atlas.runAgent(slug, message)" },
  { type: "tool", label: "Tools", hint: "atlas.callTool(slug, fn, args)" },
];

const key = (t: { type: string; id: string }) => `${t.type}:${t.id}`;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function DashboardEditor({
  wing,
  initial,
  options,
}: {
  wing: WingDetail;
  initial: Dashboard | null;
  options: DashboardTarget[];
}) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [dashboard, setDashboard] = useState<Dashboard | null>(initial);
  const [name, setName] = useState(initial?.name ?? "");
  const [icon, setIcon] = useState<DashboardIcon>(initial?.icon ?? "dashboard");
  const [html, setHtml] = useState(initial?.html ?? STARTER_DASHBOARD);
  const [previewHtml, setPreviewHtml] = useState(html);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set((initial?.allowedTargets ?? []).map(key)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showVersions, setShowVersions] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // Refresh the preview a moment after typing stops.
  useEffect(() => {
    const handle = window.setTimeout(() => setPreviewHtml(html), 700);
    return () => window.clearTimeout(handle);
  }, [html]);

  // Saved targets that are no longer offered (e.g. removed from the wing)
  // still show, so saving makes their removal visible.
  const allOptions = useMemo(() => {
    const seen = new Set(options.map(key));
    const extra = (dashboard?.allowedTargets ?? []).filter((t) => !seen.has(key(t)));
    return [...options, ...extra];
  }, [dashboard, options]);

  const allowed = useMemo(
    () => allOptions.filter((option) => selected.has(key(option))),
    [allOptions, selected],
  );

  const size = byteLength(html);
  const dirty =
    !dashboard ||
    dashboard.name !== name ||
    dashboard.icon !== icon ||
    dashboard.html !== html ||
    dashboard.allowedTargets.map(key).sort().join() !== [...selected].sort().join();

  function toggle(option: DashboardTarget) {
    setSelected((current) => {
      const next = new Set(current);
      const k = key(option);
      if (next.has(k)) next.delete(k);
      else if (next.size < MAX_TARGETS) next.add(k);
      return next;
    });
  }

  async function onUpload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_HTML_BYTES) {
      setError("That file is larger than 5 MB.");
      return;
    }
    setHtml(await file.text());
    if (!name.trim()) setName(file.name.replace(/\.html?$/i, "").slice(0, 120));
    setError(null);
  }

  async function save() {
    if (!name.trim()) {
      setError("Give the dashboard a name.");
      return;
    }
    if (size > MAX_HTML_BYTES) {
      setError("The HTML is larger than 5 MB.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const input = {
      name: name.trim(),
      icon,
      html,
      allowedTargets: allowed.map((t) => ({ type: t.type, id: t.id })),
    };
    try {
      const token = await getAccessToken();
      if (dashboard) {
        const next = await updateWingDashboard(token, wing.id, dashboard.id, input);
        setDashboard(next);
        setSelected(new Set(next.allowedTargets.map(key)));
        setNotice(`Saved as version ${next.version}.`);
      } else {
        const created = await createWingDashboard(token, wing.id, input);
        router.replace(`/admin/wings/${wing.id}/dashboards/${created.id}`);
      }
    } catch (reason) {
      setError(formatApiError(reason, "Failed to save dashboard"));
    } finally {
      setBusy(false);
    }
  }

  function loadRestored(next: Dashboard) {
    setDashboard(next);
    setName(next.name);
    setIcon(next.icon);
    setHtml(next.html);
    setPreviewHtml(next.html);
    setSelected(new Set(next.allowedTargets.map(key)));
    setNotice(`Restored as version ${next.version}.`);
    setShowVersions(false);
  }

  return (
    <div className="flex h-[calc(100vh-7rem)] min-h-[560px] flex-col gap-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <BackLink href={`/admin/wings/${wing.id}?tab=dashboards`} label={`Back to ${wing.name}`} />
          <div className="min-w-0">
            <p className="mono-cell truncate text-slate-muted">{wing.name}</p>
            <h1 className="truncate font-display text-xl font-semibold tracking-tight">
              {dashboard ? dashboard.name : "New dashboard"}
              {dashboard ? (
                <span className="ml-2 align-middle">
                  <Badge>v{dashboard.version}</Badge>
                </span>
              ) : null}
            </h1>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {notice ? <span className="text-xs text-teal">{notice}</span> : null}
          {dashboard ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<HistoryIcon />}
              onClick={() => setShowVersions(true)}
            >
              Versions
            </Button>
          ) : null}
          <Button
            variant="accent"
            size="sm"
            icon={<SaveIcon />}
            disabled={busy || !dirty}
            onClick={() => void save()}
          >
            {busy ? "Saving…" : dashboard ? "Save new version" : "Create"}
          </Button>
        </div>
      </header>
      <FieldError message={error ?? undefined} />

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="flex min-h-0 flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-raised/40 p-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_160px]">
            <div>
              <Label htmlFor="dash-name">Name</Label>
              <Input
                id="dash-name"
                maxLength={120}
                value={name}
                placeholder="Pipeline overview"
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="dash-icon">Icon</Label>
              <Select
                id="dash-icon"
                value={icon}
                onChange={(event) => setIcon(event.target.value as DashboardIcon)}
              >
                {DASHBOARD_ICONS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="flex min-h-[280px] flex-1 flex-col">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="dash-html" className="th-label">
                HTML
              </label>
              <div className="flex items-center gap-2">
                <span
                  className={size > MAX_HTML_BYTES ? "mono-cell text-rose" : "mono-cell text-slate-muted"}
                >
                  {formatBytes(size)} / 5 MB
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".html,.htm,text/html"
                  className="hidden"
                  onChange={(event) => {
                    void onUpload(event.target.files?.[0]);
                    event.target.value = "";
                  }}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<UploadIcon />}
                  onClick={() => fileRef.current?.click()}
                >
                  Upload
                </Button>
              </div>
            </div>
            <textarea
              id="dash-html"
              spellCheck={false}
              value={html}
              onChange={(event) => setHtml(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Tab" && !event.shiftKey) {
                  event.preventDefault();
                  const el = event.currentTarget;
                  const { selectionStart, selectionEnd } = el;
                  const next = `${html.slice(0, selectionStart)}  ${html.slice(selectionEnd)}`;
                  setHtml(next);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = selectionStart + 2;
                  });
                }
                if ((event.metaKey || event.ctrlKey) && event.key === "s") {
                  event.preventDefault();
                  if (!busy && dirty) void save();
                }
              }}
              className="min-h-0 flex-1 resize-none rounded-md border border-line bg-canvas p-3 font-mono text-xs leading-relaxed text-ink outline-none focus:border-teal focus:ring-2 focus:ring-teal/20"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="th-label">May use</span>
              <span className="mono-cell text-slate-muted">
                {selected.size} / {MAX_TARGETS}
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {GROUPS.map((group) => {
                const items = allOptions.filter((option) => option.type === group.type);
                return (
                  <fieldset key={group.type} className="rounded-lg border border-line p-2">
                    <legend className="px-1 text-xs font-semibold">{group.label}</legend>
                    <p className="mono-cell mb-1 px-1 text-slate-muted">{group.hint}</p>
                    {items.length === 0 ? (
                      <p className="px-1 text-xs text-slate-muted">
                        {group.type === "agent"
                          ? "No agents in this workspace."
                          : `Add ${group.label.toLowerCase()} to the wing first.`}
                      </p>
                    ) : (
                      <ul className="max-h-36 space-y-0.5 overflow-y-auto">
                        {items.map((option) => (
                          <li key={key(option)}>
                            <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-mist/70">
                              <input
                                type="checkbox"
                                className="size-3.5"
                                checked={selected.has(key(option))}
                                onChange={() => toggle(option)}
                              />
                              <span className="min-w-0 flex-1 truncate">{option.name}</span>
                              <span className="mono-cell truncate text-slate-muted">{option.slug}</span>
                              {!option.published ? <Badge tone="warning">draft</Badge> : null}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                  </fieldset>
                );
              })}
            </div>
          </div>
        </section>

        <section className="flex min-h-[320px] flex-col overflow-hidden rounded-xl border border-line">
          <div className="flex items-center justify-between gap-2 border-b border-line bg-raised/60 px-3 py-1.5">
            <span className="th-label">Preview</span>
            <div className="flex items-center gap-2">
              {!dashboard ? (
                <span className="text-xs text-slate-muted">Tools work after the first save.</span>
              ) : null}
              <Button
                size="icon"
                variant="ghost"
                aria-label="Reload preview"
                title="Reload preview"
                onClick={() => setPreviewHtml(`${html}\n<!-- ${Date.now()} -->`)}
              >
                <RefreshIcon />
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <WingDashboardFrame
              html={previewHtml}
              wing={{ id: wing.id, slug: wing.slug, name: wing.name }}
              dashboard={{
                id: dashboard?.id ?? null,
                name: name || "Preview",
                version: dashboard?.version ?? null,
              }}
              targets={allowed}
              preview
            />
          </div>
        </section>
      </div>

      {showVersions && dashboard ? (
        <VersionsDialog
          wingId={wing.id}
          dashboard={dashboard}
          onClose={() => setShowVersions(false)}
          onRestored={loadRestored}
        />
      ) : null}
    </div>
  );
}

function VersionsDialog({
  wingId,
  dashboard,
  onClose,
  onRestored,
}: {
  wingId: string;
  dashboard: Dashboard;
  onClose: () => void;
  onRestored: (dashboard: Dashboard) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [versions, setVersions] = useState<DashboardVersion[] | null>(null);
  const [viewing, setViewing] = useState<DashboardVersionDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listDashboardVersions(await getAccessToken(), wingId, dashboard.id);
        if (!cancelled) setVersions(rows);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Failed to load versions"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dashboard.id, dashboard.version, getAccessToken, wingId]);

  async function view(version: DashboardVersion) {
    setBusy(true);
    setError(null);
    try {
      setViewing(await getDashboardVersion(await getAccessToken(), wingId, dashboard.id, version.id));
    } catch (reason) {
      setError(formatApiError(reason, "Failed to load version"));
    } finally {
      setBusy(false);
    }
  }

  async function restore(version: DashboardVersion) {
    if (
      !window.confirm(
        `Bring back version ${version.version}? It is saved as a new version; nothing in history is lost.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onRestored(
        await restoreDashboardVersion(await getAccessToken(), wingId, dashboard.id, version.id),
      );
    } catch (reason) {
      setError(formatApiError(reason, "Failed to restore version"));
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Version history"
      subtitle={`${dashboard.name} · every save is kept`}
      onClose={onClose}
      className="max-w-4xl"
    >
      <FieldError message={error ?? undefined} />
      <div className="grid min-h-0 gap-3 md:grid-cols-[260px_1fr]">
        <ul className="max-h-[60vh] space-y-1 overflow-y-auto">
          {versions === null ? (
            <li className="text-sm text-slate-muted">Loading…</li>
          ) : (
            versions.map((version) => {
              const live = version.version === dashboard.version;
              return (
                <li
                  key={version.id}
                  className={
                    viewing?.id === version.id
                      ? "rounded-lg border border-teal bg-teal/5 p-2"
                      : "rounded-lg border border-line p-2"
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold">v{version.version}</span>
                    {live ? <Badge tone="success">current</Badge> : null}
                  </div>
                  <p className="mono-cell truncate text-slate-muted">
                    {version.createdBy} · {formatRelative(version.createdAt)}
                  </p>
                  <p className="mono-cell text-slate-muted">{formatBytes(version.sizeBytes)}</p>
                  <div className="mt-1.5 flex gap-1">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void view(version)}>
                      View
                    </Button>
                    {!live ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RefreshIcon />}
                        disabled={busy}
                        onClick={() => void restore(version)}
                      >
                        Restore
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })
          )}
        </ul>
        <div className="min-h-[300px]">
          {viewing ? (
            <textarea
              readOnly
              aria-label={`HTML of version ${viewing.version}`}
              value={viewing.html}
              className="h-[60vh] w-full resize-none rounded-md border border-line bg-canvas p-3 font-mono text-xs leading-relaxed text-ink"
            />
          ) : (
            <p className="rounded-md border border-dashed border-line px-3 py-10 text-center text-sm text-slate-muted">
              Choose a version to see its HTML.
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { SetPasswordForm } from "@/components/users/SetPasswordForm";
import { changeMyPassword } from "@/lib/api/admin";
import { formatApiError } from "@/lib/agentos/client";
import {
  getSession,
  listSignedInDevices,
  signOutDevice,
  signOutOtherDevices,
  type SignedInDevice,
} from "@/lib/auth/session";
import { devAuth } from "@/lib/env";
import { formatRelative } from "@/lib/utils";

const METHOD_LABEL: Record<string, string> = {
  password: "Password",
  google: "Google",
  microsoft: "Microsoft",
  support: "Support Mode",
  embed: "Embedded",
};

/** A short, readable name for a browser user agent ("Chrome on macOS"). */
export function describeDevice(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Android/.test(ua)
          ? "Android"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "Unknown device";
}

export function AccountSecurityDialog({ onClose }: { onClose: () => void }) {
  const [devices, setDevices] = useState<SignedInDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDevices(await listSignedInDevices());
      setError(null);
    } catch {
      setError("Could not load your signed-in devices.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function endOne(id: string) {
    setBusy(id);
    try {
      await signOutDevice(id);
      await load();
    } catch {
      setError("Could not sign that device out.");
    } finally {
      setBusy(null);
    }
  }

  async function endOthers() {
    setBusy("others");
    try {
      await signOutOtherDevices();
      await load();
    } catch {
      setError("Could not sign the other devices out.");
    } finally {
      setBusy(null);
    }
  }

  const others = devices?.filter((device) => !device.current).length ?? 0;

  return (
    <Modal
      title="Sign-in & security"
      onClose={onClose}
      className="h-auto max-h-[92vh] max-w-xl"
    >
      <div className="space-y-6 p-1">
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-ink">Change password</h2>
          <p className="text-xs text-slate-muted">
            Your other devices are signed out when the password changes.
          </p>
          <SetPasswordForm
            includeCurrent
            submitLabel="Change password"
            pendingLabel="Changing…"
            onSubmit={async ({ currentPassword, password }) => {
              const session = await getSession();
              try {
                await changeMyPassword(
                  session?.accessToken ?? "",
                  currentPassword ?? "",
                  password,
                  password,
                );
              } catch (reason) {
                throw new Error(formatApiError(reason, "Could not change the password"));
              }
              await load();
            }}
          />
        </section>

        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">Signed-in devices</h2>
            {others ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void endOthers()}
              >
                {busy === "others" ? "Signing out…" : "Sign out other devices"}
              </Button>
            ) : null}
          </div>
          {error ? <p className="text-sm text-rose">{error}</p> : null}
          {devices === null && !error ? (
            <p className="text-sm text-slate-muted">Loading…</p>
          ) : null}
          <ul className="divide-y divide-line rounded-md border border-line">
            {(devices ?? []).map((device) => (
              <li key={device.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm text-ink">
                    {describeDevice(device.user_agent)}
                    {device.current ? <Badge tone="success">this device</Badge> : null}
                    {device.support_by ? <Badge tone="warning">support</Badge> : null}
                  </p>
                  {device.support_by ? (
                    <p className="truncate text-xs text-amber">
                      Signed in as you by {device.support_by} (platform support)
                    </p>
                  ) : null}
                  <p className="truncate text-xs text-slate-muted">
                    {METHOD_LABEL[device.method] ?? device.method}
                    {device.ip ? ` · ${device.ip}` : ""} · active{" "}
                    {formatRelative(device.last_seen_at)}
                  </p>
                </div>
                {device.current ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void endOne(device.id)}
                  >
                    {busy === device.id ? "Signing out…" : "Sign out"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

/** Opens the dialog. Hidden with VITE_DEV_AUTH, where nobody really signs in. */
export function AccountSecurityButton() {
  const [open, setOpen] = useState(false);
  if (devAuth()) return null;
  return (
    <>
      <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Security
      </Button>
      {/* Portal: headers use backdrop blur, which would trap a fixed overlay inside them. */}
      {open
        ? createPortal(<AccountSecurityDialog onClose={() => setOpen(false)} />, document.body)
        : null}
    </>
  );
}

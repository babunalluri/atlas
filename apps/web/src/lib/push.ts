/**
 * Web Push in this browser: turn notifications on or off for this device.
 *
 * Atlas registers a small service worker (`/atlas-push-sw.js`) that shows each
 * push and opens Atlas when it's clicked. The browser's push subscription is
 * sent to Atlas, which only accepts known push services.
 */

import { getPushConfig, removePushSubscription, savePushSubscription } from "@/lib/api/notifications";

export const SERVICE_WORKER_URL = "/atlas-push-sw.js";

export type PushState = "unsupported" | "disabled" | "denied" | "off" | "on";

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Base64url (as VAPID keys are written) to the bytes PushManager wants. */
export function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded = (value + "=".repeat((4 - (value.length % 4)) % 4))
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function bytesToUrlBase64(buffer: ArrayBuffer | null): string {
  if (!buffer) return "";
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A short name for this browser, so people can tell their devices apart. */
export function deviceLabel(userAgent = navigator.userAgent): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Mac OS X/.test(userAgent)
        ? "Mac"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_URL);
  return existing ?? navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/" });
}

export async function currentPushState(accessToken: string): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  const config = await getPushConfig(accessToken);
  if (!config.enabled) return "disabled";
  if (Notification.permission === "denied") return "denied";
  const existing = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_URL);
  const subscription = await existing?.pushManager.getSubscription();
  if (!subscription) return "off";
  // Keep the server's copy current (and owned by whoever is signed in now).
  await savePushSubscription(accessToken, serialize(subscription));
  return "on";
}

function serialize(subscription: PushSubscription) {
  return {
    endpoint: subscription.endpoint,
    keys: {
      p256dh: bytesToUrlBase64(subscription.getKey("p256dh")),
      auth: bytesToUrlBase64(subscription.getKey("auth")),
    },
    label: deviceLabel(),
  };
}

export async function enablePush(accessToken: string): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  const config = await getPushConfig(accessToken);
  if (!config.enabled || !config.public_key) return "disabled";
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const worker = await registration();
  await navigator.serviceWorker.ready;
  let subscription = await worker.pushManager.getSubscription();
  if (subscription) {
    // A subscription made with another server key can't receive our pushes.
    const key = subscription.options.applicationServerKey;
    if (key && bytesToUrlBase64(key) !== config.public_key) {
      await subscription.unsubscribe();
      subscription = null;
    }
  }
  subscription ??= await worker.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(config.public_key),
  });
  await savePushSubscription(accessToken, serialize(subscription));
  return "on";
}

export async function disablePush(accessToken: string): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  const existing = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_URL);
  const subscription = await existing?.pushManager.getSubscription();
  if (subscription) {
    await removePushSubscription(accessToken, subscription.endpoint).catch(() => undefined);
    await subscription.unsubscribe();
  }
  return "off";
}

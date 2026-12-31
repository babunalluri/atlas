/**
 * Web Push as a browser sees it. A real subscription needs the browser vendor's
 * push service, which tests can't reach; instead the test makes the browser's keys,
 * hands the page a subscription built from them, and reads what Atlas sent to the
 * push service stand-in by decrypting it (RFC 8291, aes128gcm) with those keys.
 */
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from "node:crypto";

import type { Page } from "@playwright/test";

import type { OutboxEntry } from "./api";

export type BrowserKeys = { endpoint: string; p256dh: string; auth: string; ecdh: ECDH; authSecret: Buffer };
export type PushMessage = { id: string; title: string; body: string; url: string };

function b64url(data: Buffer): string {
  return data.toString("base64url");
}

/** Keys for one browser, with an endpoint at Google's push service (`e2e-gone`/`e2e-down` in it make the stand-in refuse). */
export function browserKeys(name: string): BrowserKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const authSecret = randomBytes(16);
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
    p256dh: b64url(ecdh.getPublicKey()),
    auth: b64url(authSecret),
    ecdh,
    authSecret,
  };
}

/** What a browser sends Atlas when it subscribes. */
export function subscription(keys: BrowserKeys, label?: string) {
  return { endpoint: keys.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, ...(label ? { label } : {}) };
}

/** Read a push the way the browser would. */
export function decryptPush(entry: OutboxEntry, keys: BrowserKeys): PushMessage {
  const encrypted = Buffer.from((entry.body as { encrypted: string }).encrypted, "base64");
  const salt = encrypted.subarray(0, 16);
  const idLength = encrypted[20];
  const serverKey = encrypted.subarray(21, 21 + idLength);
  const record = encrypted.subarray(21 + idLength);
  const shared = keys.ecdh.computeSecret(serverKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), keys.ecdh.getPublicKey(), serverKey]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, keys.authSecret, info, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  // The last record ends with a 2 delimiter, then any zero padding.
  let end = padded.length - 1;
  while (end > 0 && padded[end] === 0) end -= 1;
  if (padded[end] !== 2) throw new Error("not a final aes128gcm record");
  return JSON.parse(padded.subarray(0, end).toString("utf8")) as PushMessage;
}

/**
 * Let this page turn on push: notifications are allowed, and the browser's push
 * manager hands out a subscription made from these keys (kept across reloads,
 * like a real one, until it is unsubscribed).
 */
export async function allowPush(page: Page, keys: BrowserKeys): Promise<void> {
  await page.context().grantPermissions(["notifications"]);
  await page.addInitScript((sub) => {
    const STORE = "e2e-push-subscription";
    const bytes = (value: string) => {
      const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
      return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)).buffer;
    };
    const make = (serverKey: string) => ({
      endpoint: sub.endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: bytes(serverKey) },
      getKey: (name: string) => bytes(name === "p256dh" ? sub.p256dh : sub.auth),
      unsubscribe: async () => {
        localStorage.removeItem(STORE);
        return true;
      },
      toJSON: () => ({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }),
    });
    const toBase64Url = (key: BufferSource) => {
      const view = key instanceof ArrayBuffer ? new Uint8Array(key) : new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
      return btoa(String.fromCharCode(...view)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
      const key = options?.applicationServerKey;
      const serverKey = typeof key === "string" ? key : key ? toBase64Url(key) : "";
      localStorage.setItem(STORE, serverKey);
      return make(serverKey) as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async function () {
      const serverKey = localStorage.getItem(STORE);
      return (serverKey === null ? null : make(serverKey)) as unknown as PushSubscription;
    };
  }, { endpoint: keys.endpoint, p256dh: keys.p256dh, auth: keys.auth });
}

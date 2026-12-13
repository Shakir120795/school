// Native push registration (Capacitor). No-ops in a regular browser.
// When the app runs inside the Android/iOS shell: request permission,
// register with FCM/APNs, and send the device token to the API so the
// worker can deliver PUSH copies of notices.
//
// Browser Web Push (Phase 29 WS9) lives at the bottom of this file:
// VAPID-based PushManager subscriptions registered with the API and
// delivered by the web-push helper on the server. It is opt-in only —
// nothing here ever prompts on page load; the user taps "Enable
// notifications" (Notifications view) first.
import { Capacitor } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import { api, session } from "./api.js";

export async function initPush() {
  // Phase 49b (10 Nov 2026): native push FILHAAL BAND hai.
  // Shakir ke phone par teeno apps khulte hi band ho rahi thi —
  // wajah yahi thi: Firebase (google-services.json) abhi app me
  // hai hi nahi, aur bina uske PushNotifications.register()
  // native taraf crash karta hai. Pehli baar permission popup
  // par ruka raha, Allow ke baad har launch par register() seedha
  // takraya. Jab Firebase setup ho jayega, app builds me
  // VITE_NATIVE_PUSH=on karke ye rasta khulega. Tab tak app ke
  // andar notifications app ke Inbox me hi aati hain.
  if (import.meta.env.VITE_NATIVE_PUSH !== "on") return;
  if (!Capacitor.isNativePlatform() || !session.accessToken || !session.schoolId) return;
  try {
    const perm = await PushNotifications.requestPermissions();
    if (perm.receive !== "granted") return;
    await PushNotifications.register();
    PushNotifications.addListener("registration", async ({ value }) => {
      await api(`/schools/${session.schoolId}/push-tokens`, {
        method: "POST",
        body: { token: value, platform: Capacitor.getPlatform() },
      });
    });
  } catch (e) {
    console.warn("push registration failed", e);
  }
}

// ---------------------------------------------------------------------
// Browser Web Push (VAPID). The service worker itself is registered by
// main.js; here we only manage the PushManager subscription.

export function webPushSupported() {
  return (
    !Capacitor.isNativePlatform() &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Server push config: { configured, publicKey }. Never throws. */
export async function fetchPushConfig() {
  try {
    const r = await api("/push/config", { school: false });
    if (r.status === 200) return r.json;
  } catch {
    /* offline etc. — treat as unconfigured */
  }
  return { configured: false, publicKey: null };
}

/** Current state for the UI: "unsupported" | "off" | "on" | "denied". */
export async function webPushState() {
  if (!webPushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && (await reg.pushManager.getSubscription());
    if (sub && Notification.permission === "granted") return "on";
  } catch {
    /* fall through */
  }
  return "off";
}

/**
 * Ask permission, subscribe with the server VAPID key and POST the
 * subscription to the API. Call ONLY from a user gesture (button tap).
 * Returns { ok: true } or { ok: false, reason }.
 */
const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(label)), ms)),
]);

export async function enableWebPush() {
  try {
  if (!webPushSupported()) return { ok: false, reason: "unsupported" };
  if (!session.accessToken || !session.schoolId) return { ok: false, reason: "not-logged-in" };
  const cfg = await fetchPushConfig();
  if (!cfg.configured || !cfg.publicKey) return { ok: false, reason: "not-configured" };
  const permission = await withTimeout(Notification.requestPermission(), 30000, "permission-timeout");
  if (permission !== "granted") return { ok: false, reason: permission };
  let reg = await navigator.serviceWorker.getRegistration();
  if (!reg) reg = await navigator.serviceWorker.register("/sw.js");
  reg = await withTimeout(navigator.serviceWorker.ready, 10000, "sw-timeout");
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await withTimeout(reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
    }), 20000, "subscribe-timeout");
  }
  const r = await api(`/schools/${session.schoolId}/push-subscriptions`, {
    method: "POST",
    body: { subscription: sub.toJSON() },
  });
  if (r.status !== 201) return { ok: false, reason: `server-${r.status}` };
  return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 80) };
  }
}

/** Unsubscribe this browser and deactivate the server-side row. */
export async function disableWebPush() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && (await reg.pushManager.getSubscription());
    if (sub) {
      if (session.schoolId) {
        await api(`/schools/${session.schoolId}/push-subscriptions`, {
          method: "DELETE",
          body: { endpoint: sub.endpoint },
        }).catch(() => {});
      }
      await sub.unsubscribe();
    }
  } catch {
    /* best-effort */
  }
  return { ok: true };
}

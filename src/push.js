// Client side of job-dispatch push notifications: registering the
// service worker, subscribing/unsubscribing this device, and (for
// Control Room) firing a push after dispatching or reassigning a job.

import { getToken, reportUnauthorized } from "./auth.js";

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

export function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function apiFetch(path, opts = {}) {
  const token = getToken();
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    reportUnauthorized(body.reason);
    throw new Error("Session expired — please sign in again.");
  }
  return res;
}

export async function getPushStatus() {
  if (!pushSupported()) return { supported: false, permission: "unsupported", subscribed: false };
  const permission = Notification.permission;
  let subscribed = false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) {
      const sub = await reg.pushManager.getSubscription();
      subscribed = !!sub;
    }
  } catch (e) { /* treat as not subscribed */ }
  return { supported: true, permission, subscribed };
}

export async function enableJobAlerts() {
  if (!pushSupported()) throw new Error("This browser doesn't support push notifications.");
  const publicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
  if (!publicKey) throw new Error("Push notifications aren't configured yet — ask your Manager.");

  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;

  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission wasn't granted.");

  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  const res = await apiFetch("/api/push-subscribe", {
    method: "POST",
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Couldn't save the subscription.");
  }
}

// Every fresh login wipes this account's server-side subscriptions (see
// claimActiveSession in api/_lib/auth.js) — necessary so a device left
// signed in elsewhere actually stops getting alerts, but it means the
// device that just logged in would otherwise need "Turn on job alerts"
// clicked again every single time, even signing back in on the same
// browser it always uses. Called right after every successful login: if
// this device already has notification permission and an existing local
// subscription (from having enabled it before), silently re-registers
// that same subscription server-side — no permission prompt, no banner,
// nothing for the user to notice or click. If it was never enabled on
// this device, this is a no-op and the "Turn on job alerts" banner still
// shows as normal.
export async function resyncJobAlertsIfEnabled() {
  try {
    if (!pushSupported() || Notification.permission !== "granted") return;
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return;
    await apiFetch("/api/push-subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
  } catch (e) { /* best-effort — worst case, the banner reappears and they click it again */ }
}

// Tells the server to stop sending pushes to this device — but, deliberately,
// does NOT unsubscribe the browser's own local registration. Signing back
// into the same account on the same device (the overwhelmingly common
// case — SESSION_EXPIRY / the operator inactivity timeout / an ordinary
// sign-out and back in) can then silently restore delivery via
// resyncJobAlertsIfEnabled() below, with no permission prompt and no
// banner, because the local subscription this device already has is
// still sitting there ready to be re-registered. Only the server-side
// record — the thing that actually controls who gets notified — is
// removed here.
export async function disableJobAlerts() {
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return;
    // A plain fetch, not apiFetch — this also runs from the forced-logout
    // handler itself (session already gone by then), and apiFetch's 401
    // handling calls back into that same handler, which calls this again,
    // recursing for as long as the DELETE keeps failing. A stale/missing
    // token here just means the server-side record was likely already
    // cleaned up another way (e.g. claimActiveSession on a new login).
    const token = getToken();
    await fetch("/api/push-subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    }).catch(() => {});
  } catch (e) { /* best-effort */ }
}

// Sends the signed-in user a test push on whatever device(s) they already
// have alerts turned on for — lets them confirm delivery actually works
// without waiting for a real job dispatch.
export async function sendTestPush() {
  try {
    const res = await apiFetch("/api/push-test", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data.error || `Failed (${res.status})` };
    return data;
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

// Tells an already-dispatched job's patrolman it's been cancelled — same
// best-effort/never-throw contract as notifyJobDispatch/notifyStandDown.
export async function notifyJobCancelled({ jobId, loginName, role, cancelReason }) {
  try {
    const res = await apiFetch("/api/notify-job", {
      method: "POST",
      body: JSON.stringify({ mode: "cancelled", jobId, loginName, role, cancelReason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, sent: 0, total: 0, error: data.error || `Failed (${res.status})` };
    return { ok: true, sent: data.sent ?? 0, total: data.total ?? 0 };
  } catch (e) {
    console.error("notifyJobCancelled failed:", e);
    return { ok: false, sent: 0, total: 0, error: e.message || String(e) };
  }
}

// Best-effort — a failed push should never block dispatching a job.
// Returns a result so the caller can tell Control Room what happened
// (no subscribed device, delivery failed, or delivered) rather than
// dispatching blind — resolves rather than throws even on failure.
export async function notifyJobDispatch({ jobId, loginName, role, title, body }) {
  try {
    const res = await apiFetch("/api/notify-job", {
      method: "POST",
      body: JSON.stringify({ jobId, loginName, role, title, body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, sent: 0, total: 0, error: data.error || `Failed (${res.status})` };
    return { ok: true, sent: data.sent ?? 0, total: data.total ?? 0 };
  } catch (e) {
    console.error("notifyJobDispatch failed:", e);
    return { ok: false, sent: 0, total: 0, error: e.message || String(e) };
  }
}

// Notifies the patrolman a job is being taken away from them (reassigned
// to someone else) — same best-effort/never-throw contract as
// notifyJobDispatch.
export async function notifyStandDown({ jobId, loginName, role, patrolmanName, reassignedToName }) {
  try {
    const res = await apiFetch("/api/notify-job", {
      method: "POST",
      body: JSON.stringify({ mode: "standdown", jobId, loginName, role, patrolmanName, reassignedToName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, sent: 0, total: 0, error: data.error || `Failed (${res.status})` };
    return { ok: true, sent: data.sent ?? 0, total: data.total ?? 0 };
  } catch (e) {
    console.error("notifyStandDown failed:", e);
    return { ok: false, sent: 0, total: 0, error: e.message || String(e) };
  }
}

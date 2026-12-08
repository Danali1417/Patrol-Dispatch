// Client side of the Control Room notice ticker. See api/notices.js for
// the real mechanics and who can read/write what.

import { getToken, reportUnauthorized } from "./auth.js";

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

export async function fetchNotices() {
  const res = await apiFetch("/api/notices");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load notices (${res.status})`);
  return body.notices || [];
}

export async function createNotice({ text, showFrom, showUntil }) {
  const res = await apiFetch("/api/notices", { method: "POST", body: JSON.stringify({ mode: "create", text, showFrom, showUntil }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't save the notice (${res.status})`);
  return body.notice;
}

export async function updateNotice({ id, text, showFrom, showUntil }) {
  const res = await apiFetch("/api/notices", { method: "POST", body: JSON.stringify({ mode: "update", id, text, showFrom, showUntil }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't save the notice (${res.status})`);
  return body.notice;
}

export async function removeNotice(id) {
  const res = await apiFetch("/api/notices", { method: "POST", body: JSON.stringify({ mode: "remove", id }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't remove the notice (${res.status})`);
  return body;
}

export function noticeStatus(notice, now = Date.now()) {
  const from = new Date(notice.showFrom).getTime();
  const until = new Date(notice.showUntil).getTime();
  if (now < from) return "scheduled";
  if (now >= until) return "expired";
  return "live";
}

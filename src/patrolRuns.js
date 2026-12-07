// Client side of patrol Run execution — start/visit-site/finish for a
// patrolman's assigned run sheet, and Dan's today's-progress list. See
// api/patrol-runs.js for the real mechanics.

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

export async function fetchMyRuns() {
  const res = await apiFetch("/api/patrol-runs?mode=mine");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load your run (${res.status})`);
  return body.runs || [];
}

export async function startRun({ runSheetId, lat, lng, accuracy }) {
  const res = await apiFetch("/api/patrol-runs", { method: "POST", body: JSON.stringify({ mode: "start", runSheetId, lat, lng, accuracy }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't start the run (${res.status})`);
  return body;
}

export async function visitRunSite({ runSheetId, siteId }) {
  const res = await apiFetch("/api/patrol-runs", { method: "POST", body: JSON.stringify({ mode: "visitSite", runSheetId, siteId }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't log that visit (${res.status})`);
  return body;
}

export async function finishRun({ runSheetId, lat, lng, accuracy }) {
  const res = await apiFetch("/api/patrol-runs", { method: "POST", body: JSON.stringify({ mode: "finish", runSheetId, lat, lng, accuracy }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't finish the run (${res.status})`);
  return body;
}

export async function fetchTodaysRunLogs(date) {
  const res = await apiFetch(`/api/patrol-runs${date ? `?date=${encodeURIComponent(date)}` : ""}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load run progress (${res.status})`);
  return body.logs || [];
}

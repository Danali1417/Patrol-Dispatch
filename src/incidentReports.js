// Client side of incident reports — submitting one (patrolman/provider)
// and listing/reviewing them (Dan's Control Room). See
// api/incident-reports.js for why this is its own endpoint rather than
// going through the generic ops:* key proxy in api/kv.js.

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

export async function submitIncidentReport(data) {
  const res = await apiFetch("/api/incident-reports", { method: "POST", body: JSON.stringify(data) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't submit the report (${res.status})`);
  return body.report;
}

export async function fetchIncidentReports() {
  const res = await apiFetch("/api/incident-reports");
  if (!res.ok) return [];
  const body = await res.json().catch(() => ({}));
  return body.reports || [];
}

export async function reviewIncidentReport(id, patch) {
  const res = await apiFetch("/api/incident-reports", { method: "POST", body: JSON.stringify({ mode: "review", id, ...patch }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't update the report (${res.status})`);
  return body.report;
}

// Client side of Pay Sheets — fetching the real-attendance-derived hours
// summary for a pay period. See api/timesheets.js for how hours are
// actually computed.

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

export async function fetchTimesheetSummary(from, to) {
  const res = await apiFetch(`/api/timesheets?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load pay sheet data (${res.status})`);
  return body.byPatrolman || [];
}

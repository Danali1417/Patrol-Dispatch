// Client side of clock-in/out and timesheet approval on existing Roster
// entries — confirm/clock-in/clock-out/suggest-a-correction (patrolman/
// provider), and list/review (Dan's Control Room). There's no
// create/cancel/edit here: a roster entry becomes clockable the moment
// it has start/end times, set from Roster/Schedule itself (see
// api/patrol-shifts.js for the real mechanics).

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

export async function fetchMyShifts() {
  const res = await apiFetch("/api/patrol-shifts?mode=mine");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load your schedule (${res.status})`);
  return body.shifts || [];
}

export async function respondToShift(shiftId, answer) {
  const res = await apiFetch("/api/patrol-shifts", { method: "POST", body: JSON.stringify({ mode: "respond", shiftId, answer }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't respond (${res.status})`);
  return body;
}

export async function clockShift({ shiftId, kind, lat, lng, accuracy, note }) {
  const res = await apiFetch("/api/patrol-shifts", { method: "POST", body: JSON.stringify({ mode: "clock", shiftId, kind, lat, lng, accuracy, note }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't clock ${kind} (${res.status})`);
  return body;
}

export async function suggestTimesheet({ shiftId, start, end, breakMinutes, note }) {
  const res = await apiFetch("/api/patrol-shifts", { method: "POST", body: JSON.stringify({ mode: "suggestTimesheet", shiftId, start, end, breakMinutes, note }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't submit — try again (${res.status})`);
  return body;
}

export async function manualClockShift({ shiftId, kind, time, note }) {
  const res = await apiFetch("/api/patrol-shifts", { method: "POST", body: JSON.stringify({ mode: "manualClock", shiftId, kind, time, note }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't clock ${kind} for them (${res.status})`);
  return body.shift;
}

export async function fetchAllShifts() {
  const res = await apiFetch("/api/patrol-shifts");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't load shifts (${res.status})`);
  return body.shifts || [];
}

export async function reviewTimesheet({ shiftId, action, start, end, breakMinutes, reason, payTemplateId }) {
  const res = await apiFetch("/api/patrol-shifts", { method: "POST", body: JSON.stringify({ mode: "review", shiftId, action, start, end, breakMinutes, reason, payTemplateId }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Couldn't save — try again (${res.status})`);
  return body.shift;
}

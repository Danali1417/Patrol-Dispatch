// Clock-in/out and timesheet approval directly on existing Roster
// entries (ops:roster) — there is no separate "shift" record to create.
// A roster entry becomes clockable the instant it has both a startTime
// and an endTime set (added from Roster/Schedule, same place Dan already
// assigns a patrolman to a run — see parseShiftTimeRange in App.jsx);
// nothing else needs doing for it to show up here.
//
// Confirmation/attendance/timesheet/clock-attempt data lives in its own
// table (ops:rosterAttendance), one row per roster entry id, so clocking
// in never has to rewrite the whole roster array — the same array every
// operator/manager session polls for job dispatch.
//
// Clock-in/out is GPS-validated against the entry's RUN's shared
// start/finish point (ops:runStartPoints — see RunStartPointEditor in
// App.jsx), not any one specific site: a rostered shift can cover
// several sites within that run, it only has to begin and end at the
// one shared muster point.
//
// Dan-only for listing/reviewing every clockable roster entry; a
// patrolman/provider can only ever touch their own, and only through the
// specific modes below — never a raw read/write of the roster or
// attendance collections.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvSet } from "./_lib/supabase.js";
import { computeShiftPay, resolveRateRule } from "./_lib/payRates.js";

const ROSTER_KEY = "ops:roster";
const ATTENDANCE_KEY = "ops:rosterAttendance";
const RUN_START_POINTS_KEY = "ops:runStartPoints";
const PAY_RATE_TEMPLATES_KEY = "ops:payRateTemplates";
const PAY_RATE_RULES_KEY = "ops:payRateRules";
const PUBLIC_HOLIDAYS_KEY = "ops:publicHolidays";

const MAX_GPS_ACCURACY_M = 150;
const CLOCK_IN_EARLY_MINUTES = 15;
const DEFAULT_GEOFENCE_RADIUS_M = 100;

function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

async function loadJsonArray(key) {
  const raw = await kvGet(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}
async function saveAttendance(list) {
  await kvSet(ATTENDANCE_KEY, JSON.stringify(list));
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function blankTimesheet() {
  return {
    status: "open",
    guardStart: null, guardEnd: null, guardBreakMinutes: null, guardNote: "", guardUpdatedAt: null,
    approvedStart: null, approvedEnd: null, approvedBreakMinutes: null, approvedBy: null, approvedAt: null,
    rejectReason: "", payTemplateId: null, paySnapshot: null,
  };
}
function blankAttendanceRow(rosterEntryId) {
  return { rosterEntryId, confirmation: "pending", respondedAt: null, attendance: null, timesheet: blankTimesheet(), clockAttempts: [] };
}

function isClockable(entry) {
  return !!(entry.startTime && entry.endTime);
}
function addDaysToDateStr(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
// An overnight shift (e.g. 17:30-06:00) ends the next calendar day —
// comparing "HH:MM" strings works because they're always zero-padded.
// Without this, an overnight shift's end lands *before* its start,
// giving it a negative/zero duration and making it look already over
// the moment it begins.
function shiftStartEndIso(entry) {
  const start = `${entry.date}T${entry.startTime}:00`;
  const endDate = entry.endTime <= entry.startTime ? addDaysToDateStr(entry.date, 1) : entry.date;
  return { start, end: `${endDate}T${entry.endTime}:00` };
}

// The roster entry's `run` is its region/zone name — Control Room calls
// it "siteName" in the Timesheets UI purely as a display label; a
// rostered shift isn't scoped to one specific site the way the geofence
// check is scoped to the run's shared start/finish point.
function composeShift(entry, row) {
  const r = row || blankAttendanceRow(entry.id);
  return {
    id: entry.id, date: entry.date, startTime: entry.startTime, endTime: entry.endTime,
    patrolmanLoginName: entry.patrolmanLoginName, patrolmanName: entry.patrolmanName,
    siteName: entry.run, region: entry.run,
    confirmation: r.confirmation, respondedAt: r.respondedAt,
    attendance: r.attendance, timesheet: r.timesheet || blankTimesheet(), clockAttempts: r.clockAttempts || [],
  };
}

export default async function handler(req, res) {
  const body = req.body || {};
  const mode = req.method === "GET" ? (req.query?.mode || "list") : (body.mode || "");

  // ---- Patrolman/provider-facing modes — each one only ever touches the caller's own roster entries ----

  if (req.method === "GET" && mode === "mine") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const attendanceByEntryId = new Map(attendance.map((a) => [a.rosterEntryId, a]));
      const shifts = roster
        .filter((r) => r.patrolmanLoginName === session.loginName && isClockable(r))
        .map((r) => composeShift(r, attendanceByEntryId.get(r.id)))
        .sort((a, b) => new Date(`${a.date}T${a.startTime}`) - new Date(`${b.date}T${b.startTime}`));
      return res.status(200).json({ shifts });
    } catch (err) {
      console.error("patrol-shifts (mine) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "respond") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { shiftId, answer } = body;
    if (!shiftId || !["confirmed", "declined"].includes(answer)) return res.status(400).json({ error: "shiftId and a valid answer are required." });
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const entry = roster.find((r) => r.id === shiftId && r.patrolmanLoginName === session.loginName && isClockable(r));
      if (!entry) return res.status(404).json({ error: "Shift not found." });
      const idx = attendance.findIndex((a) => a.rosterEntryId === shiftId);
      let row = idx === -1 ? blankAttendanceRow(shiftId) : attendance[idx];
      if (row.confirmation === "confirmed" || row.confirmation === "declined") {
        return res.status(400).json({ error: "This shift has already been responded to." });
      }
      row = { ...row, confirmation: answer, respondedAt: new Date().toISOString() };
      if (idx === -1) attendance.push(row); else attendance[idx] = row;
      await saveAttendance(attendance);
      return res.status(200).json({ ok: true, shift: composeShift(entry, row) });
    } catch (err) {
      console.error("patrol-shifts (respond) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "clock") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { shiftId, kind, lat, lng, accuracy, note } = body;
    if (!shiftId || !["in", "out"].includes(kind)) return res.status(400).json({ error: "shiftId and a valid kind are required." });
    try {
      const [roster, attendance, startPoints] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY), loadJsonArray(RUN_START_POINTS_KEY)]);
      const entry = roster.find((r) => r.id === shiftId && r.patrolmanLoginName === session.loginName && isClockable(r));
      if (!entry) return res.status(404).json({ error: "Shift not found." });
      const idx = attendance.findIndex((a) => a.rosterEntryId === shiftId);
      const row = idx === -1 ? blankAttendanceRow(shiftId) : attendance[idx];

      const startPoint = startPoints.find((p) => p.zoneName === entry.run);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const { start, end } = shiftStartEndIso(entry);
      const startMs = new Date(start).getTime();
      const endMs = new Date(end).getTime();

      let distanceM = null;
      if (typeof lat === "number" && typeof lng === "number" && startPoint?.geofence?.center) {
        distanceM = Math.round(distanceMeters(lat, lng, startPoint.geofence.center.lat, startPoint.geofence.center.lng));
      }
      const radius = startPoint?.geofence?.radiusMeters || DEFAULT_GEOFENCE_RADIUS_M;

      function logAttempt(result) {
        row.clockAttempts = [...(row.clockAttempts || []), { kind, lat: lat ?? null, lng: lng ?? null, accuracy: accuracy ?? null, distanceM, result, ts: nowIso }];
      }
      function refuse(reason) {
        logAttempt(reason);
        if (idx === -1) attendance.push(row); else attendance[idx] = row;
        return saveAttendance(attendance).then(() => res.status(200).json({ ok: false, error: reason }));
      }

      if (kind === "in") {
        if (row.confirmation === "pending") row.confirmation = "confirmed"; // clocking in auto-confirms, same as Guard Platform
        if (row.confirmation === "declined") return refuse("This shift was declined.");
        if (row.attendance?.clockInAt) return refuse("Already clocked in.");
        if (nowMs < startMs - CLOCK_IN_EARLY_MINUTES * 60000) return refuse(`Too early — clock-in opens ${CLOCK_IN_EARLY_MINUTES} minutes before the shift starts.`);
        if (nowMs > endMs) return refuse("This shift has already ended.");
        if (!startPoint?.geofence?.center) return refuse("This run has no start/finish point set — ask Control Room to set one before clocking in.");
        if (distanceM === null) return refuse("Location unavailable — enable location and try again.");
        if (typeof accuracy === "number" && accuracy > MAX_GPS_ACCURACY_M) return refuse(`Location isn't accurate enough (±${Math.round(accuracy)}m) — try again somewhere with a clearer GPS signal.`);
        if (distanceM > radius) return refuse(`Too far from the start point (${distanceM}m away, needs to be within ${radius}m).`);

        logAttempt("ok");
        row.attendance = {
          ...(row.attendance || {}),
          clockInAt: nowIso, clockInLat: lat, clockInLng: lng, clockInAccuracy: accuracy ?? null,
          clockInMethod: "gps", clockInBy: session.loginName, clockInNote: (note || "").trim(),
        };
      } else {
        if (!row.attendance?.clockInAt) return refuse("Not clocked in yet.");
        if (row.attendance?.clockOutAt) return refuse("Already clocked out.");
        const earlyMinutes = Math.round((endMs - nowMs) / 60000);
        if (earlyMinutes > 15 && !note?.trim()) return refuse("Clocking out more than 15 minutes before the shift ends needs a reason.");

        logAttempt("ok");
        row.attendance = {
          ...row.attendance,
          clockOutAt: nowIso, clockOutLat: lat ?? null, clockOutLng: lng ?? null,
          clockOutMethod: "gps", clockOutBy: session.loginName, clockOutNote: (note || "").trim(),
          clockOutDistanceM: distanceM, clockOutOffSite: distanceM !== null ? distanceM > radius : null,
        };
      }
      if (idx === -1) attendance.push(row); else attendance[idx] = row;
      await saveAttendance(attendance);
      return res.status(200).json({ ok: true, shift: composeShift(entry, row) });
    } catch (err) {
      console.error("patrol-shifts (clock) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "suggestTimesheet") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { shiftId, start, end, breakMinutes, note } = body;
    if (!shiftId || !start || !end || !note?.trim()) return res.status(400).json({ error: "shiftId, start, end, and a note are required." });
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const entry = roster.find((r) => r.id === shiftId && r.patrolmanLoginName === session.loginName && isClockable(r));
      if (!entry) return res.status(404).json({ error: "Shift not found." });
      if (new Date(end).getTime() <= new Date(start).getTime()) return res.status(400).json({ error: "End must be after start." });
      const idx = attendance.findIndex((a) => a.rosterEntryId === shiftId);
      const row = idx === -1 ? blankAttendanceRow(shiftId) : attendance[idx];
      if (!row.timesheet) row.timesheet = blankTimesheet();
      if (row.timesheet.status === "approved") return res.status(400).json({ error: "This timesheet has already been approved." });
      row.timesheet = {
        ...row.timesheet, status: "open",
        guardStart: start, guardEnd: end, guardBreakMinutes: breakMinutes != null ? Number(breakMinutes) : null,
        guardNote: note.trim(), guardUpdatedAt: new Date().toISOString(),
      };
      if (idx === -1) attendance.push(row); else attendance[idx] = row;
      await saveAttendance(attendance);
      return res.status(200).json({ ok: true, shift: composeShift(entry, row) });
    } catch (err) {
      console.error("patrol-shifts (suggestTimesheet) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // ---- Dan-only Control Room modes ----

  const session = await requireRole(req, res, ["manager"]);
  if (!session) return;
  if (!isDanLogin(session)) return res.status(403).json({ error: "Not available on this account yet" });

  if (req.method === "GET") {
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const attendanceByEntryId = new Map(attendance.map((a) => [a.rosterEntryId, a]));
      const shifts = roster.filter(isClockable).map((r) => composeShift(r, attendanceByEntryId.get(r.id)));
      return res.status(200).json({ shifts });
    } catch (err) {
      console.error("patrol-shifts (list) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "manualClock") {
    // Control Room clocking a patrolman in/out on their behalf — a phone
    // died, no signal at the site, whatever the reason — so no GPS/geofence
    // check runs here at all; a note explaining why is mandatory instead,
    // and the attendance record is marked clockInMethod/clockOutMethod:
    // "manual" with clockInBy/clockOutBy set to Dan's own login, so it's
    // always clear in Timesheets that this wasn't the patrolman's own
    // clock-in. `time` lets Dan backdate it to when it actually happened,
    // defaulting to now.
    const { shiftId, kind, time, note } = body;
    if (!shiftId || !["in", "out"].includes(kind)) return res.status(400).json({ error: "shiftId and a valid kind are required." });
    if (!note?.trim()) return res.status(400).json({ error: "A note explaining why Control Room is clocking this is required." });
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const entry = roster.find((r) => r.id === shiftId && isClockable(r));
      if (!entry) return res.status(404).json({ error: "Shift not found." });
      const idx = attendance.findIndex((a) => a.rosterEntryId === shiftId);
      const row = idx === -1 ? blankAttendanceRow(shiftId) : attendance[idx];
      const atIso = time ? new Date(time).toISOString() : new Date().toISOString();

      if (kind === "in") {
        if (row.attendance?.clockInAt) return res.status(400).json({ error: "Already clocked in." });
        if (row.confirmation === "pending") row.confirmation = "confirmed";
        row.attendance = {
          ...(row.attendance || {}),
          clockInAt: atIso, clockInLat: null, clockInLng: null, clockInAccuracy: null,
          clockInMethod: "manual", clockInBy: session.loginName, clockInNote: note.trim(),
        };
      } else {
        if (!row.attendance?.clockInAt) return res.status(400).json({ error: "Not clocked in yet." });
        if (row.attendance?.clockOutAt) return res.status(400).json({ error: "Already clocked out." });
        row.attendance = {
          ...row.attendance,
          clockOutAt: atIso, clockOutLat: null, clockOutLng: null,
          clockOutMethod: "manual", clockOutBy: session.loginName, clockOutNote: note.trim(),
          clockOutDistanceM: null, clockOutOffSite: null,
        };
      }
      if (idx === -1) attendance.push(row); else attendance[idx] = row;
      await saveAttendance(attendance);
      return res.status(200).json({ ok: true, shift: composeShift(entry, row) });
    } catch (err) {
      console.error("patrol-shifts (manualClock) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "review") {
    const { shiftId, action, start, end, breakMinutes, reason, payTemplateId } = body;
    if (!shiftId || !["approve", "reject", "unapprove"].includes(action)) {
      return res.status(400).json({ error: "shiftId and a valid action are required." });
    }
    try {
      const [roster, attendance] = await Promise.all([loadJsonArray(ROSTER_KEY), loadJsonArray(ATTENDANCE_KEY)]);
      const entry = roster.find((r) => r.id === shiftId);
      if (!entry) return res.status(404).json({ error: "Shift not found." });
      const idx = attendance.findIndex((a) => a.rosterEntryId === shiftId);
      const row = idx === -1 ? blankAttendanceRow(shiftId) : attendance[idx];
      if (!row.timesheet) row.timesheet = blankTimesheet();

      if (action === "approve") {
        if (!start || !end) return res.status(400).json({ error: "start and end are required to approve." });
        const breakMins = breakMinutes != null ? Number(breakMinutes) : 0;
        // Resolves which Rate Template pays this shift — an explicit
        // payTemplateId overrides the auto-resolved one (see
        // resolveRateRule), same as Guard Platform's per-shift override.
        // Either way the computed amount is frozen into paySnapshot right
        // now, so a later Rate Rule/Template edit never retroactively
        // changes pay that's already been approved — only un-approving
        // (below) clears the snapshot and forces a fresh resolve.
        const [templates, rules, publicHolidays] = await Promise.all([
          loadJsonArray(PAY_RATE_TEMPLATES_KEY), loadJsonArray(PAY_RATE_RULES_KEY), loadJsonArray(PUBLIC_HOLIDAYS_KEY),
        ]);
        const resolved = resolveRateRule(rules, { dateIso: entry.date, staffLoginName: entry.patrolmanLoginName, run: entry.run });
        const finalTemplateId = payTemplateId || resolved?.templateId || null;
        const template = templates.find((t) => t.id === finalTemplateId) || null;
        const calc = computeShiftPay({ start, end, breakMinutes: breakMins }, template, publicHolidays);
        row.timesheet = {
          ...row.timesheet, status: "approved",
          approvedStart: start, approvedEnd: end, approvedBreakMinutes: breakMins,
          approvedBy: session.displayName, approvedAt: new Date().toISOString(), rejectReason: "",
          payTemplateId: finalTemplateId, paySnapshot: template ? { templateName: template.name, ...calc } : null,
        };
      } else if (action === "reject") {
        row.timesheet = {
          ...row.timesheet, status: "rejected",
          approvedBy: session.displayName, approvedAt: new Date().toISOString(), rejectReason: (reason || "").trim(),
        };
      } else {
        row.timesheet = {
          ...row.timesheet, status: "open", approvedStart: null, approvedEnd: null, approvedBreakMinutes: null,
          approvedBy: null, approvedAt: null, rejectReason: "", payTemplateId: null, paySnapshot: null,
        };
      }
      if (idx === -1) attendance.push(row); else attendance[idx] = row;
      await saveAttendance(attendance);
      return res.status(200).json({ ok: true, shift: composeShift(entry, row) });
    } catch (err) {
      console.error("patrol-shifts (review) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  return res.status(400).json({ error: "Unknown mode." });
}

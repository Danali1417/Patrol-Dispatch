// Rostered shifts at a Permanent Patrol Site, with real GPS clock-in/out
// and a timesheet approval workflow — modeled on Guard Platform's own
// shifts/attendance/timesheet split (kept as one combined record here
// since this app stores collections as plain JSON blobs, not relational
// tables): rostered times live on the shift itself, what was actually
// clocked lives in `attendance`, and the guard's own suggested correction
// plus the office's final approved times live in `timesheet` — none of
// these ever overwrite each other, so there's always a record of what was
// rostered vs. what was clocked vs. what was approved.
//
// Scoped to Permanent Patrol Sites only (they already have a drawn
// geofence — see SiteGeofenceEditor in App.jsx) — alarm-response dispatch
// jobs are a different, already-real concept (see JobDetailPatrolman's
// onsite/offsite) and aren't shifts.
//
// Dan-only for creating/reviewing shifts, same gate as the rest of this
// Control Room pilot. A patrolman/provider can only ever touch their own
// shifts, and only through the specific modes below — never a raw
// read/write of the whole collection.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvSet } from "./_lib/supabase.js";

const SHIFTS_KEY = "ops:patrolShifts";
const PERMANENT_PATROL_SITES_KEY = "ops:permanentPatrolSites";

const MAX_GPS_ACCURACY_M = 150;
const CLOCK_IN_EARLY_MINUTES = 15;
const DEFAULT_GEOFENCE_RADIUS_M = 100;

function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

async function loadShifts() {
  const raw = await kvGet(SHIFTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}
async function saveShifts(shifts) {
  await kvSet(SHIFTS_KEY, JSON.stringify(shifts));
}
async function loadSites() {
  const raw = await kvGet(PERMANENT_PATROL_SITES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function makeShiftId() {
  return `shift_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Haversine distance in meters — the geofence is a plain point+radius
// (see SiteGeofenceEditor), so this is all clock-in validation needs;
// no mapping library required server-side.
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
    rejectReason: "",
  };
}

function shiftStartEndIso(shift) {
  return { start: `${shift.date}T${shift.startTime}:00`, end: `${shift.date}T${shift.endTime}:00` };
}

export default async function handler(req, res) {
  const body = req.body || {};
  const mode = req.method === "GET" ? (req.query?.mode || "list") : (body.mode || "create");

  // ---- Patrolman/provider-facing modes — each one only ever touches the caller's own shifts ----

  if (req.method === "GET" && mode === "mine") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    try {
      const shifts = await loadShifts();
      const mine = shifts.filter((s) => s.patrolmanLoginName === session.loginName && s.status !== "cancelled");
      return res.status(200).json({ shifts: mine });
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
      const shifts = await loadShifts();
      const idx = shifts.findIndex((s) => s.id === shiftId && s.patrolmanLoginName === session.loginName);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      if (shifts[idx].confirmation === "confirmed" || shifts[idx].confirmation === "declined") {
        return res.status(400).json({ error: "This shift has already been responded to." });
      }
      shifts[idx] = { ...shifts[idx], confirmation: answer, respondedAt: new Date().toISOString() };
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift: shifts[idx] });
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
      const [shifts, sites] = await Promise.all([loadShifts(), loadSites()]);
      const idx = shifts.findIndex((s) => s.id === shiftId && s.patrolmanLoginName === session.loginName);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      const shift = shifts[idx];
      if (shift.status === "cancelled") return res.status(400).json({ error: "This shift has been cancelled." });

      const site = sites.find((s) => s.id === shift.permanentPatrolSiteId);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const { start, end } = shiftStartEndIso(shift);
      const startMs = new Date(start).getTime();
      const endMs = new Date(end).getTime();

      let distanceM = null;
      if (typeof lat === "number" && typeof lng === "number" && site?.geofence?.center) {
        distanceM = Math.round(distanceMeters(lat, lng, site.geofence.center.lat, site.geofence.center.lng));
      }
      const radius = site?.geofence?.radiusMeters || DEFAULT_GEOFENCE_RADIUS_M;

      function logAttempt(result) {
        shift.clockAttempts = [...(shift.clockAttempts || []), { kind, lat: lat ?? null, lng: lng ?? null, accuracy: accuracy ?? null, distanceM, result, ts: nowIso }];
      }
      function refuse(reason) {
        logAttempt(reason);
        shifts[idx] = shift;
        return saveShifts(shifts).then(() => res.status(200).json({ ok: false, error: reason }));
      }

      if (kind === "in") {
        if (shift.confirmation === "pending") shift.confirmation = "confirmed"; // clocking in auto-confirms, same as Guard Platform
        if (shift.confirmation === "declined") return refuse("This shift was declined.");
        if (shift.attendance?.clockInAt) return refuse("Already clocked in.");
        if (nowMs < startMs - CLOCK_IN_EARLY_MINUTES * 60000) return refuse(`Too early — clock-in opens ${CLOCK_IN_EARLY_MINUTES} minutes before the shift starts.`);
        if (nowMs > endMs) return refuse("This shift has already ended.");
        if (!site?.geofence?.center) return refuse("This site has no location set — ask Control Room to set one before clocking in.");
        if (distanceM === null) return refuse("Location unavailable — enable location and try again.");
        if (typeof accuracy === "number" && accuracy > MAX_GPS_ACCURACY_M) return refuse(`Location isn't accurate enough (±${Math.round(accuracy)}m) — try again somewhere with a clearer GPS signal.`);
        if (distanceM > radius) return refuse(`Too far from the site (${distanceM}m away, needs to be within ${radius}m).`);

        logAttempt("ok");
        shift.attendance = {
          ...(shift.attendance || {}),
          clockInAt: nowIso, clockInLat: lat, clockInLng: lng, clockInAccuracy: accuracy ?? null,
          clockInMethod: "gps", clockInBy: session.loginName, clockInNote: (note || "").trim(),
        };
      } else {
        if (!shift.attendance?.clockInAt) return refuse("Not clocked in yet.");
        if (shift.attendance?.clockOutAt) return refuse("Already clocked out.");
        const earlyMinutes = Math.round((endMs - nowMs) / 60000);
        if (earlyMinutes > 15 && !note?.trim()) return refuse("Clocking out more than 15 minutes before the shift ends needs a reason.");

        logAttempt("ok");
        shift.attendance = {
          ...shift.attendance,
          clockOutAt: nowIso, clockOutLat: lat ?? null, clockOutLng: lng ?? null,
          clockOutMethod: "gps", clockOutBy: session.loginName, clockOutNote: (note || "").trim(),
          clockOutDistanceM: distanceM, clockOutOffSite: distanceM !== null ? distanceM > radius : null,
        };
      }
      shifts[idx] = shift;
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift });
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
      const shifts = await loadShifts();
      const idx = shifts.findIndex((s) => s.id === shiftId && s.patrolmanLoginName === session.loginName);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      const shift = shifts[idx];
      if (!shift.timesheet) shift.timesheet = blankTimesheet();
      if (shift.timesheet.status === "approved") return res.status(400).json({ error: "This timesheet has already been approved." });
      if (new Date(end).getTime() <= new Date(start).getTime()) return res.status(400).json({ error: "End must be after start." });
      shift.timesheet = {
        ...shift.timesheet, status: "open",
        guardStart: start, guardEnd: end, guardBreakMinutes: breakMinutes != null ? Number(breakMinutes) : null,
        guardNote: note.trim(), guardUpdatedAt: new Date().toISOString(),
      };
      shifts[idx] = shift;
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift });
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
      const shifts = await loadShifts();
      return res.status(200).json({ shifts });
    } catch (err) {
      console.error("patrol-shifts (list) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "create") {
    const { permanentPatrolSiteId, siteName, patrolmanLoginName, patrolmanName, date, startTime, endTime } = body;
    if (!permanentPatrolSiteId || !patrolmanLoginName || !date || !startTime || !endTime) {
      return res.status(400).json({ error: "Site, patrolman, date, start time, and end time are required." });
    }
    try {
      const shifts = await loadShifts();
      const shift = {
        id: makeShiftId(), permanentPatrolSiteId, siteName: siteName || "", patrolmanLoginName, patrolmanName: patrolmanName || patrolmanLoginName,
        date, startTime, endTime, status: "published", confirmation: "pending", respondedAt: null,
        attendance: null, timesheet: blankTimesheet(), clockAttempts: [],
        createdAt: new Date().toISOString(),
      };
      shifts.push(shift);
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift });
    } catch (err) {
      console.error("patrol-shifts (create) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "cancel") {
    const { shiftId } = body;
    if (!shiftId) return res.status(400).json({ error: "shiftId is required." });
    try {
      const shifts = await loadShifts();
      const idx = shifts.findIndex((s) => s.id === shiftId);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      shifts[idx] = { ...shifts[idx], status: "cancelled" };
      await saveShifts(shifts);
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error("patrol-shifts (cancel) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "editShift") {
    const { shiftId, date, startTime, endTime } = body;
    if (!shiftId) return res.status(400).json({ error: "shiftId is required." });
    try {
      const shifts = await loadShifts();
      const idx = shifts.findIndex((s) => s.id === shiftId);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      if (shifts[idx].timesheet?.status === "approved") return res.status(400).json({ error: "Can't change a shift whose timesheet is already approved — unapprove it first." });
      shifts[idx] = { ...shifts[idx], date: date || shifts[idx].date, startTime: startTime || shifts[idx].startTime, endTime: endTime || shifts[idx].endTime };
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift: shifts[idx] });
    } catch (err) {
      console.error("patrol-shifts (editShift) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (mode === "review") {
    const { shiftId, action, start, end, breakMinutes, reason } = body;
    if (!shiftId || !["approve", "reject", "unapprove"].includes(action)) {
      return res.status(400).json({ error: "shiftId and a valid action are required." });
    }
    try {
      const shifts = await loadShifts();
      const idx = shifts.findIndex((s) => s.id === shiftId);
      if (idx === -1) return res.status(404).json({ error: "Shift not found." });
      const shift = shifts[idx];
      if (!shift.timesheet) shift.timesheet = blankTimesheet();

      if (action === "approve") {
        if (!start || !end) return res.status(400).json({ error: "start and end are required to approve." });
        shift.timesheet = {
          ...shift.timesheet, status: "approved",
          approvedStart: start, approvedEnd: end, approvedBreakMinutes: breakMinutes != null ? Number(breakMinutes) : 0,
          approvedBy: session.displayName, approvedAt: new Date().toISOString(), rejectReason: "",
        };
      } else if (action === "reject") {
        shift.timesheet = {
          ...shift.timesheet, status: "rejected",
          approvedBy: session.displayName, approvedAt: new Date().toISOString(), rejectReason: (reason || "").trim(),
        };
      } else {
        shift.timesheet = { ...shift.timesheet, status: "open", approvedStart: null, approvedEnd: null, approvedBreakMinutes: null, approvedBy: null, approvedAt: null, rejectReason: "" };
      }
      shifts[idx] = shift;
      await saveShifts(shifts);
      return res.status(200).json({ ok: true, shift });
    } catch (err) {
      console.error("patrol-shifts (review) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  return res.status(400).json({ error: "Unknown mode." });
}

// Execution side of a Run Sheet (see RunSheetsManager in App.jsx, and
// ops:runSheets / ops:runStartPoints in api/kv.js for how Dan defines
// the ordered sites and the shared start/finish point) — a patrolman
// starts their assigned run from that run's geofenced start/finish
// point, taps off each site as they visit it, then finishes back at the
// same point. One run log per (runSheet, date, patrolman), same
// GPS-validated pattern as api/patrol-shifts.js's clock-in/out.
//
// Dan-only for viewing every run's progress; a patrolman/provider can
// only ever touch the run sheet they're assigned to, and only today's
// log for it.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvSet } from "./_lib/supabase.js";

const RUN_LOGS_KEY = "ops:patrolRunLogs";
const RUN_SHEETS_KEY = "ops:runSheets";
const RUN_START_POINTS_KEY = "ops:runStartPoints";
const PERMANENT_PATROL_SITES_KEY = "ops:permanentPatrolSites";

const MAX_GPS_ACCURACY_M = 150;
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
async function saveLogs(logs) {
  await kvSet(RUN_LOGS_KEY, JSON.stringify(logs));
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function checkGeofence(point, lat, lng, accuracy) {
  if (!point?.geofence?.center) return "This run has no start/finish point set — ask Control Room to set one.";
  if (typeof lat !== "number" || typeof lng !== "number") return "Location unavailable — enable location and try again.";
  if (typeof accuracy === "number" && accuracy > MAX_GPS_ACCURACY_M) return `Location isn't accurate enough (±${Math.round(accuracy)}m) — try again somewhere with a clearer GPS signal.`;
  const radius = point.geofence.radiusMeters || DEFAULT_GEOFENCE_RADIUS_M;
  const distanceM = Math.round(distanceMeters(lat, lng, point.geofence.center.lat, point.geofence.center.lng));
  if (distanceM > radius) return `Too far from the start point (${distanceM}m away, needs to be within ${radius}m).`;
  return null;
}

function makeLogId() {
  return `runlog_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export default async function handler(req, res) {
  const body = req.body || {};
  const mode = req.method === "GET" ? (req.query?.mode || "list") : (body.mode || "");

  // ---- Patrolman/provider-facing modes ----

  if (req.method === "GET" && mode === "mine") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    try {
      const [runSheets, startPoints, sites, logs] = await Promise.all([
        loadJsonArray(RUN_SHEETS_KEY), loadJsonArray(RUN_START_POINTS_KEY), loadJsonArray(PERMANENT_PATROL_SITES_KEY), loadJsonArray(RUN_LOGS_KEY),
      ]);
      const mySheets = runSheets.filter((rs) => rs.assigneeLoginName === session.loginName);
      const date = todayISO();
      const sitesById = new Map(sites.map((s) => [s.id, s]));
      const result = mySheets.map((rs) => ({
        runSheet: { id: rs.id, name: rs.name, region: rs.region, sites: (rs.siteIds || []).map((id) => sitesById.get(id)).filter(Boolean).map((s) => ({ id: s.id, name: s.name, address: s.address })) },
        startPoint: startPoints.find((p) => p.zoneName === rs.region) || null,
        log: logs.find((l) => l.runSheetId === rs.id && l.date === date) || null,
      }));
      return res.status(200).json({ runs: result });
    } catch (err) {
      console.error("patrol-runs (mine) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "start") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { runSheetId, lat, lng, accuracy } = body;
    if (!runSheetId) return res.status(400).json({ error: "runSheetId is required." });
    try {
      const [runSheets, startPoints, logs] = await Promise.all([loadJsonArray(RUN_SHEETS_KEY), loadJsonArray(RUN_START_POINTS_KEY), loadJsonArray(RUN_LOGS_KEY)]);
      const runSheet = runSheets.find((rs) => rs.id === runSheetId && rs.assigneeLoginName === session.loginName);
      if (!runSheet) return res.status(404).json({ error: "Run not found." });
      const date = todayISO();
      if (logs.some((l) => l.runSheetId === runSheetId && l.date === date)) {
        return res.status(200).json({ ok: false, error: "This run has already been started today." });
      }
      const startPoint = startPoints.find((p) => p.zoneName === runSheet.region);
      const refusal = checkGeofence(startPoint, lat, lng, accuracy);
      if (refusal) return res.status(200).json({ ok: false, error: refusal });

      const log = {
        id: makeLogId(), runSheetId, runSheetName: runSheet.name, zoneName: runSheet.region, date,
        patrolmanLoginName: session.loginName, patrolmanName: session.displayName,
        startedAt: new Date().toISOString(), startLat: lat, startLng: lng, startAccuracy: accuracy ?? null,
        siteVisits: [], finishedAt: null, finishLat: null, finishLng: null,
      };
      logs.push(log);
      await saveLogs(logs);
      return res.status(200).json({ ok: true, log });
    } catch (err) {
      console.error("patrol-runs (start) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "visitSite") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { runSheetId, siteId } = body;
    if (!runSheetId || !siteId) return res.status(400).json({ error: "runSheetId and siteId are required." });
    try {
      const logs = await loadJsonArray(RUN_LOGS_KEY);
      const date = todayISO();
      const idx = logs.findIndex((l) => l.runSheetId === runSheetId && l.date === date && l.patrolmanLoginName === session.loginName);
      if (idx === -1) return res.status(400).json({ error: "Start this run before logging a site visit." });
      const log = logs[idx];
      if (log.finishedAt) return res.status(400).json({ error: "This run has already been finished." });
      if (!log.siteVisits.some((v) => v.siteId === siteId)) {
        log.siteVisits = [...log.siteVisits, { siteId, visitedAt: new Date().toISOString() }];
      }
      logs[idx] = log;
      await saveLogs(logs);
      return res.status(200).json({ ok: true, log });
    } catch (err) {
      console.error("patrol-runs (visitSite) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST" && mode === "finish") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { runSheetId, lat, lng, accuracy } = body;
    if (!runSheetId) return res.status(400).json({ error: "runSheetId is required." });
    try {
      const [runSheets, startPoints, logs] = await Promise.all([loadJsonArray(RUN_SHEETS_KEY), loadJsonArray(RUN_START_POINTS_KEY), loadJsonArray(RUN_LOGS_KEY)]);
      const runSheet = runSheets.find((rs) => rs.id === runSheetId && rs.assigneeLoginName === session.loginName);
      if (!runSheet) return res.status(404).json({ error: "Run not found." });
      const date = todayISO();
      const idx = logs.findIndex((l) => l.runSheetId === runSheetId && l.date === date && l.patrolmanLoginName === session.loginName);
      if (idx === -1) return res.status(400).json({ error: "Start this run before finishing it." });
      const log = logs[idx];
      if (log.finishedAt) return res.status(200).json({ ok: false, error: "This run has already been finished." });
      const unvisited = (runSheet.siteIds || []).filter((id) => !log.siteVisits.some((v) => v.siteId === id));
      if (unvisited.length > 0) return res.status(200).json({ ok: false, error: `Visit every site before finishing — ${unvisited.length} left.` });

      const startPoint = startPoints.find((p) => p.zoneName === runSheet.region);
      const refusal = checkGeofence(startPoint, lat, lng, accuracy);
      if (refusal) return res.status(200).json({ ok: false, error: refusal });

      log.finishedAt = new Date().toISOString();
      log.finishLat = lat; log.finishLng = lng; log.finishAccuracy = accuracy ?? null;
      logs[idx] = log;
      await saveLogs(logs);
      return res.status(200).json({ ok: true, log });
    } catch (err) {
      console.error("patrol-runs (finish) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // ---- Dan-only Control Room mode: today's progress across every run ----

  const session = await requireRole(req, res, ["manager"]);
  if (!session) return;
  if (!isDanLogin(session)) return res.status(403).json({ error: "Not available on this account yet" });

  if (req.method === "GET") {
    try {
      const date = req.query?.date || todayISO();
      const logs = await loadJsonArray(RUN_LOGS_KEY);
      return res.status(200).json({ logs: logs.filter((l) => l.date === date) });
    } catch (err) {
      console.error("patrol-runs (list) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  return res.status(400).json({ error: "Unknown mode." });
}

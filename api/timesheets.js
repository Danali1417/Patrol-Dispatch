// Aggregates a patrolman's worked hours straight from real attendance
// data (onsiteTime -> offsiteTime on every job they were dispatched to),
// rather than a separate hand-entered/imported timesheet record — this
// app already has the real clock-in/out-equivalent data, so there's
// nothing to duplicate. Looks across both the live board (ops:jobs) and
// the archive (old jobs move out of the live blob after ~48h — see
// jobArchive.js), since a fortnight-long pay period almost always spans
// jobs that have already been archived by the time Dan runs this.
//
// Dan-only for now, same gate as the rest of this Control Room pilot.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvQueryPrefix } from "./_lib/supabase.js";
import { JOB_ARCHIVE_PREFIX } from "./_lib/keyPrefixes.js";

const JOBS_KEY = "ops:jobs";

function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

function isoDateOnly(iso) {
  return iso ? iso.slice(0, 10) : "";
}

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const session = await requireRole(req, res, ["manager"]);
  if (!session) return;
  if (!isDanLogin(session)) return res.status(403).json({ error: "Not available on this account yet" });

  const { from, to } = req.query || {};
  if (!from || !to) return res.status(400).json({ error: "from and to (YYYY-MM-DD) are required." });

  try {
    const [liveRaw, archiveRows] = await Promise.all([
      kvGet(JOBS_KEY),
      kvQueryPrefix(JOB_ARCHIVE_PREFIX, { dateField: "dispatchDate", dateFrom: from, dateTo: to, limit: 5000 }),
    ]);
    let liveJobs = [];
    try { liveJobs = liveRaw ? JSON.parse(liveRaw) : []; } catch (e) { liveJobs = []; }
    if (!Array.isArray(liveJobs)) liveJobs = [];
    const archivedJobs = archiveRows.map((r) => { try { return JSON.parse(r.value); } catch (e) { return null; } }).filter(Boolean);

    // The live board holds recent jobs regardless of date — the archive
    // query already did the date filtering, but live jobs need it here.
    const inRange = (j) => {
      const d = isoDateOnly(j.dispatchTime);
      return d && d >= from && d <= to;
    };
    const byId = new Map();
    [...archivedJobs, ...liveJobs].forEach((j) => { if (j && j.id && inRange(j)) byId.set(j.id, j); });

    const byPatrolman = {};
    for (const j of byId.values()) {
      if (!j.assigneeId || !j.onsiteTime || !j.offsiteTime) continue;
      const hours = (new Date(j.offsiteTime).getTime() - new Date(j.onsiteTime).getTime()) / 3600000;
      if (!Number.isFinite(hours) || hours <= 0) continue;
      const key = j.assigneeId;
      if (!byPatrolman[key]) byPatrolman[key] = { loginName: j.assigneeId, name: j.assigneeName || j.assigneeId, role: j.assigneeRole || "patrolman", hours: 0, jobs: [] };
      byPatrolman[key].hours += hours;
      byPatrolman[key].jobs.push({
        jobNumber: j.jobNumber || j.id, siteName: j.siteName || "", dispatchTime: j.dispatchTime,
        onsiteTime: j.onsiteTime, offsiteTime: j.offsiteTime, hours,
      });
    }
    Object.values(byPatrolman).forEach((p) => {
      p.hours = Math.round(p.hours * 100) / 100;
      p.jobs.sort((a, b) => new Date(a.dispatchTime) - new Date(b.dispatchTime));
    });

    return res.status(200).json({ byPatrolman: Object.values(byPatrolman) });
  } catch (err) {
    console.error("timesheets (summary) failed:", err);
    return res.status(500).json({ error: String(err?.message || err) });
  }
}

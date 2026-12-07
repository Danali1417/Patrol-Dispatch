// Incident reports — the patrolman/provider-facing field report (what
// happened, category, severity, photos, location), separate from the
// custom checklist templates in ops:incidentTemplates ("Site forms" in
// Control Room). Any patrolman or provider can submit one at any time,
// not tied to a specific dispatched job — an incident can happen during
// a patrol with no active job at all. Review (listing, status changes)
// is Dan-only for now, same gate as the rest of this Control Room pilot
// (see isDanLogin in App.jsx / api/kv.js) — lifting that later to every
// manager is a one-line change, not a redesign.
//
// Kept as its own endpoint rather than folded into api/kv.js's generic
// key proxy because that proxy's role gating is all-or-nothing per key
// (one set of roles for both read and write); this key needs patrolmen
// to create but never list/review, and Dan to list/review but never
// create on a patrolman's behalf.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvSet } from "./_lib/supabase.js";

const INCIDENT_REPORTS_KEY = "ops:incidentReports";

function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

async function loadStore() {
  const raw = await kvGet(INCIDENT_REPORTS_KEY);
  if (!raw) return { nextNumber: 1001, reports: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.reports)) return { nextNumber: 1001, reports: [] };
    return parsed;
  } catch (e) {
    return { nextNumber: 1001, reports: [] };
  }
}

export default async function handler(req, res) {
  if (req.method === "POST" && req.body?.mode === "review") {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    if (!isDanLogin(session)) return res.status(403).json({ error: "You don't have permission to do that." });

    const { id, status, severity, category, reviewNotes } = req.body || {};
    if (!id) return res.status(400).json({ error: "id is required." });
    try {
      const store = await loadStore();
      const idx = store.reports.findIndex((r) => r.id === id);
      if (idx === -1) return res.status(404).json({ error: "Report not found." });
      const patch = {};
      if (status !== undefined) patch.status = status;
      if (severity !== undefined) patch.severity = severity;
      if (category !== undefined) patch.category = category;
      if (reviewNotes !== undefined) patch.reviewNotes = reviewNotes;
      if (status !== undefined || reviewNotes !== undefined) {
        patch.reviewedAt = new Date().toISOString();
        patch.reviewedByLoginName = session.loginName;
        patch.reviewedByName = session.displayName;
      }
      store.reports[idx] = { ...store.reports[idx], ...patch };
      await kvSet(INCIDENT_REPORTS_KEY, JSON.stringify(store));
      return res.status(200).json({ ok: true, report: store.reports[idx] });
    } catch (err) {
      console.error("incident-reports (review) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST") {
    const session = await requireRole(req, res, ["patrolman", "provider"]);
    if (!session) return;
    const { siteName, category, severity, summary, details, photos, location, locationName } = req.body || {};
    if (!summary || !summary.trim()) return res.status(400).json({ error: "A short description of what happened is required." });
    try {
      const store = await loadStore();
      const number = store.nextNumber;
      store.nextNumber = number + 1;
      const report = {
        id: `INC-${number}`,
        reporterLoginName: session.loginName,
        reporterName: session.displayName,
        reporterRole: session.role,
        siteName: (siteName || "").trim(),
        category: category || "Other",
        severity: severity || "Low",
        summary: summary.trim(),
        details: (details || "").trim(),
        photos: Array.isArray(photos) ? photos.slice(0, 20) : [],
        location: location || null,
        locationName: locationName || null,
        reportedAt: new Date().toISOString(),
        status: "to_review",
        reviewedAt: null, reviewedByLoginName: null, reviewedByName: null, reviewNotes: "",
      };
      store.reports.push(report);
      await kvSet(INCIDENT_REPORTS_KEY, JSON.stringify(store));
      return res.status(200).json({ ok: true, report });
    } catch (err) {
      console.error("incident-reports (create) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "GET") {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    if (!isDanLogin(session)) return res.status(403).json({ error: "You don't have permission to do that." });
    try {
      const store = await loadStore();
      return res.status(200).json({ reports: store.reports });
    } catch (err) {
      console.error("incident-reports (list) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  return res.status(405).json({ error: "Method not allowed" });
}

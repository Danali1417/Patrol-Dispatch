// Authenticated proxy for the app's general-purpose data (jobs, sites,
// zones, roster, logo, company name). Replaces the client's former direct
// access to Supabase — every read and write now requires a valid session,
// except the two keys shown on the sign-in screen before anyone has
// logged in (logo, company name), which are readable by anyone but only
// writable by a Manager.

import { requireRole, requireSession } from "./_lib/auth.js";
import { kvGet, kvGetWithMeta, kvGetUpdatedAt, kvSet, kvQueryPrefix, kvDelete, kvDeletePrefix } from "./_lib/supabase.js";
// Imported from keyPrefixes.js, not jobArchive.js, deliberately — see
// that file's comment. jobArchive.js pulls in nodemailer (via mail.js),
// and this file's GET/POST handler runs on every single board poll (every
// 8s, every signed-in device, all day), the vast majority of which never
// touch mail or the archive — paying nodemailer's module-load cost on
// every one of those was a real, avoidable chunk of Vercel's Fluid Active
// CPU usage.
import { JOB_ARCHIVE_PREFIX, JOB_PHOTOS_PREFIX, JOB_CHAT_PREFIX } from "./_lib/keyPrefixes.js";
import { createUploadUrl, createReadUrl } from "./_lib/storage.js";

const RUN_SHEETS_KEY = "ops:runSheets";
const ZONE_AREAS_KEY = "ops:zoneAreas";
const PERMANENT_PATROL_SITES_KEY = "ops:permanentPatrolSites";
const INCIDENT_TEMPLATES_KEY = "ops:incidentTemplates";
const PUBLISHED_WEEKS_KEY = "ops:publishedWeeks";
const PAY_ADJUSTMENTS_KEY = "ops:payAdjustments";
const PAY_PERIOD_STATUS_KEY = "ops:payPeriodStatus";
const RUN_START_POINTS_KEY = "ops:runStartPoints";
// Mirrors Guard Platform's rate_templates/rate_template_lines — see
// api/_lib/payRates.js for how a template's lines are actually applied.
const PAY_RATE_TEMPLATES_KEY = "ops:payRateTemplates";
// Mirrors Guard Platform's rate_rules — assigns a template to a guard
// and/or a run (see resolveRateRule in api/_lib/payRates.js).
const PAY_RATE_RULES_KEY = "ops:payRateRules";

// Patrol Ops (Regions, Patrol Sites, Run Sheets) is a private pilot for
// one manager login right now, not every manager — mirrors the client's
// own isDanLogin (see App.jsx). Kept as its own check rather than folded
// into the MANAGER_ONLY_WRITE_KEYS/OPERATOR_UP_WRITE_KEYS sets below
// (which gate by role only), so these keys are both read- and
// write-restricted to that one login, and lifting the restriction later
// is a one-line change.
function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

function applyRunSheetsOp(current, op, payload) {
  switch (op) {
    case "add": {
      const runSheet = payload?.runSheet;
      if (!runSheet || !runSheet.id) throw new Error("runSheet is required");
      return [...current, runSheet];
    }
    case "update": {
      const { id, runSheet } = payload || {};
      if (!id || !runSheet) throw new Error("id and runSheet are required");
      return current.map((r) => (r.id === id ? { ...runSheet, id } : r));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((r) => r.id !== payload.id);
    }
    default:
      throw new Error(`Unknown run sheets op: ${op}`);
  }
}

// Upserts by zoneName — there's at most one mapped area per zone.
function applyZoneAreasOp(current, op, payload) {
  switch (op) {
    case "set": {
      const zoneArea = payload?.zoneArea;
      if (!zoneArea?.zoneName) throw new Error("zoneArea.zoneName is required");
      const idx = current.findIndex((z) => z.zoneName === zoneArea.zoneName);
      return idx === -1 ? [...current, zoneArea] : current.map((z, i) => (i === idx ? zoneArea : z));
    }
    case "remove": {
      if (!payload?.zoneName) throw new Error("zoneName is required");
      return current.filter((z) => z.zoneName !== payload.zoneName);
    }
    default:
      throw new Error(`Unknown zone areas op: ${op}`);
  }
}

// Upserts by zoneName — same shape as applyZoneAreasOp, one shared
// start/finish geofence per run/zone (see api/patrol-runs.js, which reads
// this directly to gate starting/finishing a patrol run).
function applyRunStartPointsOp(current, op, payload) {
  switch (op) {
    case "set": {
      const point = payload?.point;
      if (!point?.zoneName) throw new Error("point.zoneName is required");
      const idx = current.findIndex((p) => p.zoneName === point.zoneName);
      return idx === -1 ? [...current, point] : current.map((p, i) => (i === idx ? point : p));
    }
    case "remove": {
      if (!payload?.zoneName) throw new Error("zoneName is required");
      return current.filter((p) => p.zoneName !== payload.zoneName);
    }
    default:
      throw new Error(`Unknown run start points op: ${op}`);
  }
}

// Full records, same add/update/remove shape as applyRunSheetsOp above —
// a Permanent Patrol Site (customer, address, notes, region, geofence,
// schedule) is its own entity, kept entirely separate from ops:sites
// (alarm-response/ad-hoc dispatch sites — see this key's own comment
// further down), not metadata bolted onto one of those records.
function applyPermanentPatrolSitesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const record = payload?.record;
      if (!record || !record.id) throw new Error("record is required");
      return [...current, record];
    }
    case "addMany": {
      const records = Array.isArray(payload?.records) ? payload.records : [];
      return [...current, ...records];
    }
    case "update": {
      const { id, record } = payload || {};
      if (!id || !record) throw new Error("id and record are required");
      return current.map((r) => (r.id === id ? { ...record, id } : r));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((r) => r.id !== payload.id);
    }
    default:
      throw new Error(`Unknown permanent patrol sites op: ${op}`);
  }
}

// Full records again — an Incident Template (name, questions, the
// permanent patrol site ids it's assigned to) is its own entity. Nothing
// patrolman-facing reads this yet; this is the build/manage side only.
function applyIncidentTemplatesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const record = payload?.record;
      if (!record || !record.id) throw new Error("record is required");
      return [...current, record];
    }
    case "update": {
      const { id, record } = payload || {};
      if (!id || !record) throw new Error("id and record are required");
      return current.map((r) => (r.id === id ? { ...record, id } : r));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((r) => r.id !== payload.id);
    }
    default:
      throw new Error(`Unknown incident templates op: ${op}`);
  }
}

// Same add/update/remove-by-id shape as applyIncidentTemplatesOp above —
// a rate template (name + its lines) is its own entity.
function applyPayRateTemplatesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const record = payload?.record;
      if (!record || !record.id) throw new Error("record is required");
      return [...current, record];
    }
    case "update": {
      const { id, record } = payload || {};
      if (!id || !record) throw new Error("id and record are required");
      return current.map((r) => (r.id === id ? { ...record, id } : r));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((r) => r.id !== payload.id);
    }
    default:
      throw new Error(`Unknown pay rate templates op: ${op}`);
  }
}

// Same shape again, for the rules that assign a template to a guard
// and/or a run — see resolveRateRule in api/_lib/payRates.js.
function applyPayRateRulesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const record = payload?.record;
      if (!record || !record.id) throw new Error("record is required");
      return [...current, record];
    }
    case "update": {
      const { id, record } = payload || {};
      if (!id || !record) throw new Error("id and record are required");
      return current.map((r) => (r.id === id ? { ...record, id } : r));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((r) => r.id !== payload.id);
    }
    default:
      throw new Error(`Unknown pay rate rules op: ${op}`);
  }
}

// Which Mon-Sun weeks Dan has marked "Published" in the new Schedule
// preview — just a marker he can see, not a gate on what the patrolman
// app shows (that still reads every roster entry unconditionally, same
// as always). Keyed by weekStart rather than an id.
function applyPublishedWeeksOp(current, op, payload) {
  switch (op) {
    case "add": {
      const { weekStart, publishedAt } = payload || {};
      if (!weekStart) throw new Error("weekStart is required");
      if (current.some((w) => w.weekStart === weekStart)) return current;
      return [...current, { weekStart, publishedAt: publishedAt || new Date().toISOString() }];
    }
    case "remove": {
      if (!payload?.weekStart) throw new Error("weekStart is required");
      return current.filter((w) => w.weekStart !== payload.weekStart);
    }
    default:
      throw new Error(`Unknown published weeks op: ${op}`);
  }
}

// Ad-hoc additions/deductions to a patrolman's pay for a period (a bonus,
// a correction) — independent of whatever hours were actually worked.
function applyPayAdjustmentsOp(current, op, payload) {
  switch (op) {
    case "add": {
      const adjustment = payload?.adjustment;
      if (!adjustment || !adjustment.id) throw new Error("adjustment is required");
      return [...current, adjustment];
    }
    case "update": {
      const { id, adjustment } = payload || {};
      if (!id || !adjustment) throw new Error("id and adjustment are required");
      return current.map((a) => (a.id === id ? { ...adjustment, id } : a));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((a) => a.id !== payload.id);
    }
    default:
      throw new Error(`Unknown pay adjustments op: ${op}`);
  }
}

// Just a paid/not-paid checkbox per patrolman per pay period — the amount
// itself is always recomputed live from attendance + adjustments, never
// stored here. Upserted by the (patrolmanLoginName, periodStart) pair.
function applyPayPeriodStatusOp(current, op, payload) {
  switch (op) {
    case "set": {
      const { patrolmanLoginName, periodStart, periodEnd, paid, paidDate } = payload || {};
      if (!patrolmanLoginName || !periodStart) throw new Error("patrolmanLoginName and periodStart are required");
      const idx = current.findIndex((s) => s.patrolmanLoginName === patrolmanLoginName && s.periodStart === periodStart);
      const row = { patrolmanLoginName, periodStart, periodEnd, paid: !!paid, paidDate: paid ? (paidDate || new Date().toISOString()) : null };
      return idx === -1 ? [...current, row] : current.map((s, i) => (i === idx ? row : s));
    }
    default:
      throw new Error(`Unknown pay period status op: ${op}`);
  }
}

// Every Dan-only pilot key shares the same GET/POST handling (see the
// dedicated block below) — this is what tells that block which reducer
// to apply for a given key, so adding another pilot key later is just
// one more entry here, not another copy of the block itself.
const DAN_ONLY_PILOT_KEYS = {
  [RUN_SHEETS_KEY]: applyRunSheetsOp,
  [ZONE_AREAS_KEY]: applyZoneAreasOp,
  [PERMANENT_PATROL_SITES_KEY]: applyPermanentPatrolSitesOp,
  [INCIDENT_TEMPLATES_KEY]: applyIncidentTemplatesOp,
  [PUBLISHED_WEEKS_KEY]: applyPublishedWeeksOp,
  [PAY_ADJUSTMENTS_KEY]: applyPayAdjustmentsOp,
  [PAY_PERIOD_STATUS_KEY]: applyPayPeriodStatusOp,
  [RUN_START_POINTS_KEY]: applyRunStartPointsOp,
  [PAY_RATE_TEMPLATES_KEY]: applyPayRateTemplatesOp,
  [PAY_RATE_RULES_KEY]: applyPayRateRulesOp,
};

const PUBLIC_READ_KEYS = new Set(["ops:logo", "ops:companyName"]);
// Only a manager edits the Monitoring/Bureau master lists (Manager >
// Monitoring & Bureau) — Control Room only reads them (for the New Site
// dropdown) and never writes, so these sit alongside ops:outcomePhrases,
// not ops:sites.
const MANAGER_ONLY_WRITE_KEYS = new Set(["ops:logo", "ops:companyName", "ops:outcomePhrases", "ops:monitoringCompanies", "ops:bureaus", "ops:publicHolidays", "ops:responseRate", "ops:bureauRates", "ops:monitoringRates"]);
const OPERATOR_UP_WRITE_KEYS = new Set(["ops:sites", "ops:zones", "ops:roster"]);
const KNOWN_KEYS = new Set(["ops:jobs", "ops:sites", "ops:zones", "ops:roster", "ops:logo", "ops:companyName", "ops:outcomePhrases", "ops:monitoringCompanies", "ops:bureaus", "ops:publicHolidays", "ops:responseRate", "ops:bureauRates", "ops:monitoringRates"]);

// ops:sites is written by both Manager (Sites & runs) and Control Room
// (adding a site inline while dispatching), and ops:bureaus /
// ops:monitoringCompanies / ops:outcomePhrases can be edited from more
// than one open Manager tab — every write here used to be a
// client-computed full-array replacement, the same shape of bug as
// ops:jobs (see mergeJobsWrite's comment): whichever stale snapshot a
// device last polled would silently win and erase anything added
// elsewhere since, including a phrase just added in another tab/session.
// Unlike ops:jobs though,
// these lists have no reliable per-item "last touched" timestamp, and a
// legitimate single-item delete must actually shrink the list — a
// diff/carry-forward merge can't tell that apart from a stale array
// that simply forgot to mention an item. So instead every mutation is a
// named operation applied to a copy read fresh from Supabase immediately
// before writing back, the same read-then-write-immediately pattern the
// job-chat POST branch above uses.
const LIST_OP_KEYS = new Set(["ops:sites", "ops:bureaus", "ops:monitoringCompanies", "ops:outcomePhrases", "ops:roster", "ops:zones"]);

function applySitesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const site = payload?.site;
      if (!site || !site.id) throw new Error("site is required");
      return [...current, site];
    }
    case "addMany": {
      const sites = Array.isArray(payload?.sites) ? payload.sites : [];
      return [...current, ...sites];
    }
    case "update": {
      const { id, site } = payload || {};
      if (!id || !site) throw new Error("id and site are required");
      return current.map((s) => (s.id === id ? { ...site, id } : s));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((s) => s.id !== payload.id);
    }
    case "renameRun": {
      const { oldName, newName } = payload || {};
      if (!oldName || !newName) throw new Error("oldName and newName are required");
      return current.map((s) => (s.run === oldName ? { ...s, run: newName } : s));
    }
    case "clearRunForZone": {
      if (!payload?.zone) throw new Error("zone is required");
      return current.map((s) => (s.run === payload.zone ? { ...s, run: "Unassigned" } : s));
    }
    case "clearAll":
      return [];
    default:
      throw new Error(`Unknown sites op: ${op}`);
  }
}

// Same case-insensitive de-dupe + alphabetical sort as dedupeSorted() in
// App.jsx — kept in step with it since both places need to agree on what
// "the same name" means.
function dedupeSortedNames(names) {
  const seen = new Map();
  names.forEach((n) => {
    const trimmed = String(n || "").trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) seen.set(key, trimmed);
  });
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

function applyPhrasesOp(current, op, payload) {
  switch (op) {
    case "add": {
      const phrase = payload?.phrase;
      if (!phrase || !phrase.id) throw new Error("phrase is required");
      return [...current, phrase];
    }
    case "update": {
      const { id, phrase } = payload || {};
      if (!id || !phrase) throw new Error("id and phrase are required");
      return current.map((p) => (p.id === id ? { ...phrase, id } : p));
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return current.filter((p) => p.id !== payload.id);
    }
    default:
      throw new Error(`Unknown phrases op: ${op}`);
  }
}

// A run/zone name (used elsewhere as a plain array of strings, same shape
// as bureaus/monitoring companies) but with its own "rename" op since
// renaming a run needs to update the matching entry in place rather than
// remove-then-add, and (unlike bureaus/monitoring) never de-dupes on add
// — zones already checks for an existing name client-side before calling
// this, and de-duping here could silently no-op a legitimate rename.
function applyZonesOp(current, op, payload) {
  switch (op) {
    case "add": {
      if (!payload?.name) throw new Error("name is required");
      return [...current, payload.name];
    }
    case "rename": {
      const { oldName, newName } = payload || {};
      if (!oldName || !newName) throw new Error("oldName and newName are required");
      return current.map((z) => (z === oldName ? newName : z));
    }
    case "remove": {
      if (!payload?.name) throw new Error("name is required");
      return current.filter((z) => z !== payload.name);
    }
    default:
      throw new Error(`Unknown zones op: ${op}`);
  }
}

// Same id-keyed shape as sites, plus one bulk op: the Excel roster import
// used to compute its whole merged array client-side (dedupe-by
// date|run|name, patch a matching row or append a new one) from whatever
// `roster` the browser had loaded, then overwrite the entire key with it
// — exactly the stale-snapshot bug this file exists to avoid elsewhere.
// `importRows` moves that same merge logic here, applied to a copy read
// fresh immediately before writing back, and returns the created/updated
// counts the import UI shows.
function applyRosterOp(current, op, payload) {
  switch (op) {
    case "add": {
      const entry = payload?.entry;
      if (!entry || !entry.id) throw new Error("entry is required");
      return { list: [...current, entry] };
    }
    case "update": {
      const { id, entry } = payload || {};
      if (!id || !entry) throw new Error("id and entry are required");
      return { list: current.map((r) => (r.id === id ? { ...entry, id } : r)) };
    }
    case "remove": {
      if (!payload?.id) throw new Error("id is required");
      return { list: current.filter((r) => r.id !== payload.id) };
    }
    case "importRows": {
      const rows = Array.isArray(payload?.rows) ? payload.rows : [];
      const working = current.slice();
      const keyOf = (r) => `${r.date}|${String(r.run || "").toLowerCase()}|${String(r.patrolmanName || "").toLowerCase()}`;
      const indexByKey = new Map(working.map((r, idx) => [keyOf(r), idx]));
      let created = 0;
      let updated = 0;
      rows.forEach((row, i) => {
        const key = keyOf(row);
        const idx = indexByKey.get(key);
        if (idx !== undefined) {
          const patch = {};
          if (row.shift) patch.shift = row.shift;
          if (row.contactNumber) patch.contactNumber = row.contactNumber;
          if (row.securityLicenceNumber) patch.securityLicenceNumber = row.securityLicenceNumber;
          if (Object.keys(patch).length) {
            working[idx] = { ...working[idx], ...patch };
            updated++;
          }
        } else {
          working.push({ id: `roster_${Date.now()}_${i}`, ...row });
          indexByKey.set(key, working.length - 1);
          created++;
        }
      });
      return { list: working, meta: { created, updated } };
    }
    default:
      throw new Error(`Unknown roster op: ${op}`);
  }
}

function applyNameListOp(current, op, payload) {
  switch (op) {
    case "add": {
      if (!payload?.name) throw new Error("name is required");
      return dedupeSortedNames([...current, payload.name]);
    }
    case "addMany": {
      const names = Array.isArray(payload?.names) ? payload.names : [];
      return dedupeSortedNames([...current, ...names]);
    }
    case "remove": {
      if (!payload?.name) throw new Error("name is required");
      return current.filter((n) => n !== payload.name);
    }
    default:
      throw new Error(`Unknown name-list op: ${op}`);
  }
}

async function applyListOp(key, op, payload) {
  const raw = await kvGet(key);
  let current;
  try { current = raw ? JSON.parse(raw) : []; } catch (e) { current = []; }
  if (!Array.isArray(current)) current = [];

  let next;
  let meta;
  if (key === "ops:sites") {
    next = applySitesOp(current, op, payload);
  } else if (key === "ops:outcomePhrases") {
    next = applyPhrasesOp(current, op, payload);
  } else if (key === "ops:zones") {
    next = applyZonesOp(current, op, payload);
  } else if (key === "ops:roster") {
    ({ list: next, meta } = applyRosterOp(current, op, payload));
  } else {
    next = applyNameListOp(current, op, payload);
  }
  const value = JSON.stringify(next);
  await kvSet(key, value);
  return { value, meta };
}

const JOBS_KEY = "ops:jobs";

// Best-effort "how recently was this job touched" — the max timestamp
// found anywhere on it (every ISO-ish string field, plus activityLog and
// standDowns entries). Not every mutation logs an activity entry (e.g.
// the patrolman's markOnsite/submit actions don't), so this can't just
// use activityLog length; scanning every timestamp-shaped field instead
// means any current or future timestamp field is picked up automatically.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
function latestTouch(job) {
  let latest = 0;
  for (const [k, v] of Object.entries(job)) {
    if (k === "activityLog" || k === "standDowns" || k === "patrolLogs") continue;
    if (typeof v === "string" && ISO_DATE_RE.test(v)) {
      const t = Date.parse(v);
      if (t > latest) latest = t;
    }
  }
  for (const entry of job.activityLog || []) {
    const t = entry?.ts ? Date.parse(entry.ts) : NaN;
    if (t > latest) latest = t;
  }
  for (const sd of job.standDowns || []) {
    const t = Math.max(Date.parse(sd?.notifiedAt || 0) || 0, Date.parse(sd?.acknowledgedAt || 0) || 0);
    if (t > latest) latest = t;
  }
  // Random Patrol jobs (see App.jsx) can update only this array — logging
  // a new pass, or submitting an existing pass's outcome (which stamps
  // offsiteTime onto an entry already in this array, often well after its
  // onsite time), both leave every top-level ISO field unchanged — so
  // without this, a concurrent stale write could win the merge above and
  // silently drop an already-logged or already-submitted patrol.
  for (const p of job.patrolLogs || []) {
    const onsite = p?.onsiteTime || p?.time;
    const onsiteMs = onsite ? Date.parse(onsite) : NaN;
    const offsiteMs = p?.offsiteTime ? Date.parse(p.offsiteTime) : NaN;
    if (onsiteMs > latest) latest = onsiteMs;
    if (offsiteMs > latest) latest = offsiteMs;
  }
  return latest;
}

// Every write to ops:jobs is computed client-side from whatever that
// device last polled (up to 8s stale) and sent as a full replacement
// array — a plain overwrite here would let two concurrent writes (two
// operators, or the same operator in two tabs) race: whichever's stale
// snapshot omitted the other's very recent change wins and silently
// erases it. This is the same class of bug already fixed for live
// patrolman locations by splitting them into per-patrolman keys (see the
// module comment above) — ops:jobs can't be split the same way since the
// board needs it as one list, so instead:
//   - any job id the incoming write doesn't even mention is assumed to
//     belong to a concurrent write that landed since this client's last
//     poll, and is carried forward rather than dropped;
//   - for a job id present on BOTH sides, whichever copy was touched more
//     recently wins — almost always the incoming one (this write's own
//     change just stamped a fresh timestamp), unless incoming is only
//     carrying that job along unchanged from a stale base, in which case
//     blindly taking it would silently revert a more recent change made
//     elsewhere (e.g. a job a patrolman just closed reverting back to
//     "dispatched" because an unrelated, slightly-stale write elsewhere
//     still had the old pre-close copy).
// An empty array is always honored as-is — the one deliberate way this
// array is meant to shrink (see handleResetJobs in App.jsx).
async function mergeJobsWrite(incomingJson) {
  let incoming;
  try {
    incoming = JSON.parse(incomingJson);
  } catch (e) {
    throw new Error("Malformed jobs payload");
  }
  if (!Array.isArray(incoming) || incoming.length === 0) {
    await kvSet(JOBS_KEY, incomingJson);
    return incomingJson;
  }

  const currentRaw = await kvGet(JOBS_KEY);
  const current = currentRaw ? JSON.parse(currentRaw) : [];
  const currentById = new Map(current.map((j) => [j.id, j]));
  const incomingIds = new Set(incoming.map((j) => j.id));

  const reconciled = incoming.map((j) => {
    const theirs = currentById.get(j.id);
    if (!theirs) return j; // genuinely new — nothing to compare against
    return latestTouch(theirs) > latestTouch(j) ? theirs : j;
  });
  const missingFromIncoming = current.filter((j) => !incomingIds.has(j.id));
  const merged = missingFromIncoming.length ? [...reconciled, ...missingFromIncoming] : reconciled;
  const mergedJson = JSON.stringify(merged);
  await kvSet(JOBS_KEY, mergedJson);
  return mergedJson;
}

// Attendance photos live in their own per-job key instead of embedded in
// the job record, so the board's every-4-second poll (every signed-in
// device, all day) never has to move photo bytes — only the small job
// fields it actually needs to render the list. Older jobs saved before
// this split still have photos embedded; migrateEmbeddedPhotos() moves
// them out the first time ops:jobs is read after deploy and is a no-op
// on every read after that (nothing left to migrate).
async function migrateEmbeddedPhotos(rawJobsJson) {
  let jobs;
  try { jobs = JSON.parse(rawJobsJson); } catch (e) { return rawJobsJson; }
  if (!Array.isArray(jobs)) return rawJobsJson;
  const withPhotos = jobs.filter((j) => Array.isArray(j.photos) && j.photos.length > 0);
  if (withPhotos.length === 0) return rawJobsJson;

  for (const j of withPhotos) {
    await kvSet(`${JOB_PHOTOS_PREFIX}${j.id}`, JSON.stringify(j.photos));
  }
  const slimmed = jobs.map((j) => {
    if (!Array.isArray(j.photos) || j.photos.length === 0) return j;
    const { photos, ...rest } = j;
    return { ...rest, photoCount: photos.length };
  });
  const slimmedJson = JSON.stringify(slimmed);
  await kvSet(JOBS_KEY, slimmedJson);
  return slimmedJson;
}

// Looks up which job this message belongs to (for its jobNumber and who's
// assigned) and pushes a notification to whoever's on the other side of
// the conversation — the assigned patrolman if Control Room/a manager
// sent it, or every on-duty operator if the patrolman sent it (there's no
// single "control room" login to target, unlike a specific patrolman).
// push.js (web-push) is imported dynamically here rather than at module
// top level, since this is the only path in this file that ever needs
// it — loading it only on an actual chat send, instead of on every
// invocation of this file (including the board's every-8-second poll),
// is the same Active-CPU saving as keyPrefixes.js's own comment explains.
async function notifyChatMessage(jobId, session, text) {
  const jobsRaw = await kvGet(JOBS_KEY);
  const jobs = jobsRaw ? JSON.parse(jobsRaw) : [];
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return;

  const preview = text.length > 120 ? `${text.slice(0, 117)}…` : text;
  const payload = {
    title: `New message — ${job.jobNumber}`,
    body: `${session.displayName}: ${preview}`,
    jobId,
    url: "/",
    kind: "chat",
  };

  const { sendPushToRole, sendPushToPatrolman } = await import("./_lib/push.js");
  if (session.role === "patrolman" || session.role === "provider") {
    await sendPushToRole("operator", payload);
  } else if (job.assigneeId) {
    await sendPushToPatrolman(job.assigneeId, job.assigneeRole || "patrolman", payload);
  }
}

export default async function handler(req, res) {
  // Control Room / Manager searching or date-scoping what the daily
  // archive sweep (api/_lib/jobArchive.js) has moved off the live board.
  // Always filtered server-side (by term and/or date range) via the
  // `search` jsonb column, capped, never "give me the whole archive" —
  // that's what made ops:jobs itself grow unbounded before it was split
  // out, and this is the same fix applied one layer over.
  if (req.method === "GET" && req.query?.archiveQuery === "1") {
    const session = await requireRole(req, res, ["manager", "operator"]);
    if (!session) return;
    const { term, from, to } = req.query;
    try {
      const rows = await kvQueryPrefix(JOB_ARCHIVE_PREFIX, {
        term: term || undefined,
        searchFields: ["jobNumber", "siteName"],
        dateField: "dispatchDate",
        dateFrom: from || undefined,
        dateTo: to || undefined,
      });
      return res.status(200).json({ entries: rows.map((r) => ({ value: r.value, updatedAt: r.updated_at })) });
    } catch (err) {
      console.error("kv GET (jobarchive query) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // Manager-only, read-only: rebuilds candidate site records from job
  // history, for recovering from the ops:sites data-loss incident this same
  // PR fixes the cause of. Every dispatched job snapshots its site's own
  // fields at the moment of dispatch (see doDispatch in App.jsx) —
  // siteId, siteName, address, run, monitoringCo, monitoringEmail, bureau,
  // poNumber, keyInfo, alarmCode — so any site that was ever dispatched to
  // can be substantially reconstructed from whichever job referencing its
  // siteId was dispatched most recently. Only siteNotes/siteContact (never
  // copied onto a job) can't be recovered this way. Never writes anything —
  // the Manager reviews the candidates and picks which to actually add back
  // via the ordinary "addMany" sites op.
  if (req.method === "GET" && req.query?.recoverSitesPreview === "1") {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    try {
      const [liveRaw, sitesRaw, archiveRows] = await Promise.all([
        kvGet(JOBS_KEY),
        kvGet("ops:sites"),
        kvQueryPrefix(JOB_ARCHIVE_PREFIX, { limit: 5000 }),
      ]);
      let liveJobs = [];
      try { liveJobs = liveRaw ? JSON.parse(liveRaw) : []; } catch (e) { /* ignore */ }
      let currentSites = [];
      try { currentSites = sitesRaw ? JSON.parse(sitesRaw) : []; } catch (e) { /* ignore */ }
      if (!Array.isArray(liveJobs)) liveJobs = [];
      if (!Array.isArray(currentSites)) currentSites = [];

      const knownIds = new Set(currentSites.map((s) => s.id));
      const knownKeys = new Set(currentSites.map((s) => `${(s.name || "").trim().toLowerCase()}|${(s.address || "").trim().toLowerCase()}`));

      const archivedJobs = archiveRows.map((r) => { try { return JSON.parse(r.value); } catch (e) { return null; } }).filter(Boolean);
      const allJobs = [...liveJobs, ...archivedJobs].filter((j) => j && j.siteId && j.siteName && j.address);

      // Latest dispatch per siteId wins, so a since-edited site's fields
      // are as fresh as job history can offer.
      const bySiteId = new Map();
      for (const j of allJobs) {
        const prev = bySiteId.get(j.siteId);
        if (!prev || new Date(j.dispatchTime || 0) > new Date(prev.dispatchTime || 0)) bySiteId.set(j.siteId, j);
      }

      const candidates = [];
      for (const [siteId, j] of bySiteId) {
        if (knownIds.has(siteId)) continue;
        const key = `${(j.siteName || "").trim().toLowerCase()}|${(j.address || "").trim().toLowerCase()}`;
        if (knownKeys.has(key)) continue;
        candidates.push({
          id: siteId,
          name: j.siteName,
          address: j.address,
          run: j.run || "Unassigned",
          monitoringCo: j.monitoringCo || "",
          monitoringEmail: j.monitoringEmail || "",
          bureau: j.bureau || "",
          poNumber: j.poNumber || "",
          keyInfo: j.keyInfo || "",
          alarmCode: j.alarmCode || "",
          siteNotes: "",
          siteContact: "",
          lastJobNumber: j.jobNumber || "",
          lastDispatchTime: j.dispatchTime || "",
        });
      }
      candidates.sort((a, b) => a.name.localeCompare(b.name));
      return res.status(200).json({ candidates, jobsScanned: allJobs.length, currentSiteCount: currentSites.length });
    } catch (err) {
      console.error("recoverSitesPreview failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // Manager-only: "Reset test data" wiping the whole archive / all photo
  // records in one statement each, rather than ever having to enumerate
  // every row first — a plain DELETE-by-prefix stays cheap and safe
  // regardless of how large either has grown.
  if (req.method === "DELETE" && (req.query?.resetArchive === "1" || req.query?.resetPhotos === "1")) {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    try {
      if (req.query.resetArchive === "1") await kvDeletePrefix(JOB_ARCHIVE_PREFIX);
      if (req.query.resetPhotos === "1") await kvDeletePrefix(JOB_PHOTOS_PREFIX);
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error("kv reset (bulk delete) failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // A full-resolution attendance photo original is too large for this
  // app's own functions to handle in one request (see MAX_ATTENDANCE_PHOTOS's
  // comment in App.jsx), so the browser uploads it straight to Supabase
  // Storage — this just hands back a short-lived, self-authorizing URL to
  // PUT it to. Same role trust as saving the compressed copy alongside it.
  if (req.method === "POST" && req.query?.photoUploadUrl === "1") {
    const session = await requireRole(req, res, ["manager", "operator", "patrolman", "provider"]);
    if (!session) return;
    const { jobId, ext } = req.body || {};
    if (!jobId) return res.status(400).json({ error: "jobId is required" });
    try {
      const safeExt = String(ext || "jpg").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "jpg";
      const path = `${jobId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
      const { uploadUrl, path: storedPath } = await createUploadUrl(path);
      return res.status(200).json({ path: storedPath, uploadUrl });
    } catch (err) {
      console.error("photo upload URL failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // Mints a fresh signed link to view/download one original — see
  // createReadUrl's own comment for why this is never cached or stored.
  if (req.method === "GET" && req.query?.photoOriginal === "1") {
    const session = await requireSession(req, res);
    if (!session) return;
    const path = req.query?.path;
    if (!path) return res.status(400).json({ error: "path is required" });
    try {
      const url = await createReadUrl(path);
      return res.status(200).json({ url });
    } catch (err) {
      console.error("photo original URL failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // GET and DELETE pass the key as a query param; POST passes it in the body.
  const key = req.query?.key || req.body?.key;

  // Per-job attendance photos — same read/write trust as ops:jobs itself
  // (any signed-in role), just split into its own key per job so a photo
  // upload never touches the board's polled blob.
  if (typeof key === "string" && key.startsWith(JOB_PHOTOS_PREFIX)) {
    const session = await requireRole(req, res, ["manager", "operator", "patrolman", "provider"]);
    if (!session) return;
    try {
      if (req.method === "GET") {
        // Photos used to be written exactly once, at submit, and never
        // edited afterward — safe to cache outright for a full day, since
        // every open of a job's photos (Control Room, the patrolman's own
        // view, PDF generation, emailing) was otherwise re-fetching this
        // from scratch every time, by far the largest thing in these
        // responses. The "Need further action" review loop (see App.jsx)
        // can now rewrite this same key with a new set of photos on
        // resubmission, so that blind day-long cache could serve a stale —
        // even empty — photo list for up to a day after one. An ETag keyed
        // off the row's own updated_at keeps the original saving (a repeat
        // view of the same version costs just a bodyless 304) while a
        // resubmission is picked up on the very next request instead.
        const row = await kvGetWithMeta(key);
        const etag = row ? `"${new Date(row.updated_at).getTime()}"` : '"empty"';
        res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
        res.setHeader("ETag", etag);
        if (req.headers["if-none-match"] === etag) return res.status(304).end();
        return res.status(200).json({ key, value: row ? row.value : "[]" });
      }
      if (req.method === "POST") {
        const { value } = req.body || {};
        if (value === undefined) return res.status(400).json({ error: "value is required" });
        await kvSet(key, value);
        // The caller (persistJobPhotos in jobPhotos.js) never reads the
        // response — unlike ops:jobs, nothing here gets merged server-side,
        // so echoing the just-uploaded photo bytes back would just be a
        // second, pointless copy of them on the wire.
        return res.status(200).json({ ok: true });
      }
      if (req.method === "DELETE") {
        await kvDelete(key);
        return res.status(200).json({ ok: true });
      }
      return res.status(405).json({ error: "Method not allowed" });
    } catch (err) {
      console.error("kv jobphotos failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // Per-job chat between Control Room and the assigned patrolman — same
  // read/write trust as ops:jobs itself, split into its own key per job
  // for the same reason as photos above. POST only ever appends one
  // message rather than accepting a client-computed whole array: the
  // server stamps the author/role/timestamp from the session token
  // (never trusting the client's own claim of who's speaking) and reads
  // the current list immediately before appending to it, so this can't
  // silently drop a message the way a client-side stale-snapshot
  // overwrite could (see mergeJobsWrite's comment in this same file for
  // the class of bug this sidesteps).
  if (typeof key === "string" && key.startsWith(JOB_CHAT_PREFIX)) {
    const session = await requireRole(req, res, ["manager", "operator", "patrolman", "provider"]);
    if (!session) return;
    try {
      if (req.method === "GET") {
        const value = await kvGet(key);
        return res.status(200).json({ key, value: value === null ? "[]" : value });
      }
      if (req.method === "POST") {
        const text = (req.body?.message?.text || "").trim();
        if (!text) return res.status(400).json({ error: "Message text is required." });
        if (text.length > 2000) return res.status(400).json({ error: "Message is too long (2000 characters max)." });
        const raw = await kvGet(key);
        let chat;
        try { chat = raw ? JSON.parse(raw) : []; } catch (e) { chat = []; }
        if (!Array.isArray(chat)) chat = [];
        chat.push({
          ts: new Date().toISOString(),
          fromLoginName: session.loginName,
          fromName: session.displayName,
          fromRole: session.role,
          text,
        });
        const value = JSON.stringify(chat);
        await kvSet(key, value);
        // Best-effort — a patrolman with the app in the background, or an
        // operator not currently on this job, would otherwise have no
        // idea a message is waiting until they happen to open it. Never
        // awaited: a slow or failing push must not delay or fail the
        // chat send itself.
        notifyChatMessage(key.slice(JOB_CHAT_PREFIX.length), session, text).catch(() => {});
        return res.status(200).json({ key, value });
      }
      return res.status(405).json({ error: "Method not allowed" });
    } catch (err) {
      console.error("kv jobchat failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  // Patrol Ops (Regions, Patrol Sites, Run Sheets) — private pilot,
  // restricted to one manager login (see isDanLogin's own comment
  // above). Handled as its own block, same as jobphotos/jobchat above,
  // rather than through KNOWN_KEYS/the role-set machinery below, which
  // only gates by role and is shared by keys meant to stay visible to
  // every manager.
  if (DAN_ONLY_PILOT_KEYS[key]) {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    if (!isDanLogin(session)) return res.status(403).json({ error: "Not available on this account yet" });
    try {
      if (req.method === "GET") {
        const row = await kvGetWithMeta(key);
        return res.status(200).json({ key, value: row ? row.value : "[]", updatedAt: row ? row.updated_at : null });
      }
      if (req.method === "POST") {
        const { op, ...payload } = req.body || {};
        if (!op) return res.status(400).json({ error: "op is required for this key" });
        const raw = await kvGet(key);
        let current;
        try { current = raw ? JSON.parse(raw) : []; } catch (e) { current = []; }
        if (!Array.isArray(current)) current = [];
        const next = DAN_ONLY_PILOT_KEYS[key](current, op, payload);
        const value = JSON.stringify(next);
        await kvSet(key, value);
        return res.status(200).json({ key, value });
      }
      return res.status(405).json({ error: "Method not allowed" });
    } catch (err) {
      console.error("kv pilot-key failed:", err);
      return res.status(400).json({ error: String(err?.message || err) });
    }
  }

  if (!key || !KNOWN_KEYS.has(key)) {
    return res.status(400).json({ error: "Unknown or missing key" });
  }

  if (req.method === "GET") {
    if (!PUBLIC_READ_KEYS.has(key)) {
      const session = await requireSession(req, res);
      if (!session) return; // response already sent, with a reason
    }
    try {
      const since = req.query?.since;
      if (since) {
        // Checks updated_at alone first — ops:jobs in particular is polled
        // by every signed-in device all day (see BOARD_POLL_MS in
        // App.jsx), and most of those ticks see no real change at all, so
        // this skips pulling the
        // (often large) value column out of Supabase entirely for exactly
        // those ticks, rather than only skipping what gets sent back to
        // the browser afterward (see kvGetUpdatedAt's own comment).
        const updatedAt = await kvGetUpdatedAt(key);
        if (updatedAt === null) return res.status(404).json({ error: "not found" });
        const sinceMs = new Date(since).getTime();
        if (!Number.isNaN(sinceMs) && new Date(updatedAt).getTime() <= sinceMs) {
          return res.status(200).json({ key, unchanged: true, updatedAt });
        }
      }
      const row = await kvGetWithMeta(key);
      if (!row) return res.status(404).json({ error: "not found" });
      let value = row.value;
      if (key === JOBS_KEY) value = await migrateEmbeddedPhotos(value);
      return res.status(200).json({ key, value, updatedAt: row.updated_at });
    } catch (err) {
      console.error("kv GET failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST") {
    const roles = MANAGER_ONLY_WRITE_KEYS.has(key)
      ? ["manager"]
      : OPERATOR_UP_WRITE_KEYS.has(key)
      ? ["manager", "operator"]
      : ["manager", "operator", "patrolman", "provider"];
    const session = await requireRole(req, res, roles);
    if (!session) return; // response already sent

    if (LIST_OP_KEYS.has(key)) {
      const { op, ...payload } = req.body || {};
      if (!op) return res.status(400).json({ error: "op is required for this key" });
      try {
        const { value, meta } = await applyListOp(key, op, payload);
        return res.status(200).json({ key, value, ...(meta || {}) });
      } catch (err) {
        console.error("kv list-op POST failed:", err);
        return res.status(400).json({ error: String(err?.message || err) });
      }
    }

    const { value } = req.body || {};
    if (value === undefined) return res.status(400).json({ error: "value is required" });
    try {
      let finalValue = value;
      if (key === JOBS_KEY) {
        finalValue = await mergeJobsWrite(value);
      } else {
        await kvSet(key, value);
      }
      return res.status(200).json({ key, value: finalValue });
    } catch (err) {
      console.error("kv POST failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  return res.status(405).json({ error: "Method not allowed" });
}

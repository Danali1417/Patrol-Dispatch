import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, createContext } from "react";
import {
  Bell, Camera, CheckCircle2, AlertTriangle, Clock, LogOut, Mail,
  BarChart3, MapPin, KeyRound, Radio, ChevronRight, X, Copy, Send,
  ShieldAlert, ArrowLeft, Building2, Settings, Lock, Eye, EyeOff,
  Users, UserPlus, Power, Trash2, RotateCcw, Upload, Phone, CalendarDays, Ban,
  FileText, Download, Archive, Pencil, MessageSquare, Navigation, RefreshCw, Image as ImageIcon, CreditCard, LayoutDashboard, Truck,
  CheckSquare, Circle, Hash, Pin, ChevronUp, ChevronDown, Landmark, Megaphone, DollarSign
} from "lucide-react";
import {
  STATUS_META, fmtTime, fmtDateTime, isoDateOnly, isoTimeOnly,
  reportStatusLabel, REPORT_COLUMNS_BRIEF, REPORT_COLUMNS_DETAILED,
  reportRow, patrolmanRunSummary, providerSummary, operatorSummary, cancelledJobCount,
  JOB_TYPES, jobTypeLabel, isResponseJob, descriptionFieldLabel, jobTypeCounts, rosterDateFor, resolveJobRoster,
  jobCharge, formatCharge, DEFAULT_RESPONSE_RATE, jobRevisionLabel,
} from "./reportUtils.js";
import { restoreSession, login as apiLogin, logout as apiLogout, setOnUnauthorized } from "./auth.js";
import {
  listAccounts, createAccount as apiCreateAccount, updateAccount as apiUpdateAccount, updateMyAccount,
  resetPassword as apiResetPassword, changeOwnPassword as apiChangeOwnPassword,
  deleteAccount as apiDeleteAccount, bulkUpdateAccounts as apiBulkUpdateAccounts,
} from "./accountsApi.js";
import { getPushStatus, enableJobAlerts, disableJobAlerts, resyncJobAlertsIfEnabled, notifyJobDispatch, notifyStandDown } from "./push.js";
import { reverseGeocode, fetchStaticMap, forwardGeocode } from "./geocode.js";
import { fetchJobPhotos, persistJobPhotos, uploadOriginalPhoto, fetchOriginalPhotoUrl } from "./jobPhotos.js";
import { loadJobDraft, saveJobDraft, clearJobDraft } from "./jobDraft.js";
import { submitIncidentReport, fetchIncidentReports, reviewIncidentReport } from "./incidentReports.js";
import {
  fetchMyShifts, respondToShift, clockShift, suggestTimesheet,
  fetchAllShifts, reviewTimesheet, manualClockShift,
} from "./patrolShifts.js";
import { fetchMyRuns, startRun, visitRunSite, finishRun, fetchTodaysRunLogs } from "./patrolRuns.js";
import { fetchNotices, createNotice, updateNotice, removeNotice, noticeStatus } from "./controlRoomNotices.js";
import { computeShiftPay, resolveRateRule } from "./payRateCalc.js";
import { fetchJobChat, sendJobChatMessage } from "./jobChat.js";
import { searchArchivedJobs, fetchArchivedJobsInRange, resetArchiveAndPhotos, previewSiteRecovery } from "./jobArchive.js";
import { notifyLongAttendance } from "./longAttendanceAlert.js";
import { loadGoogleMaps, DEFAULT_MAP_CENTER } from "./googleMaps.js";

/* ---------------------------------------------------------------
   SEED / REFERENCE DATA
---------------------------------------------------------------- */

// Sites are no longer seeded with sample data — the board starts with an
// empty site list. Add sites as jobs come in (Control Room, from the New
// Job screen) or in bulk via Manager > Sites & runs > Import from Excel.
const DEFAULT_SITES = [];

// Zones/runs are named by you — this is only the starting list a fresh
// board is seeded with. Rename, add, or delete these from the Manager
// screen ("Sites & runs"); renaming cascades to any site or patrolman
// currently assigned to that run.
const DEFAULT_ZONES = ["North Run", "South Run", "CBD Run", "East Run", "West Run"];

// Default accounts are seeded server-side (api/_lib/defaultAccounts.js,
// hashed before ever reaching Supabase) the first time /api/accounts is
// called against an empty database — nothing password-shaped lives in
// the client bundle anymore.

const JOBS_KEY = "ops:jobs";
// Every signed-in device polls ops:jobs at this interval, all day — by
// far the highest-volume request this app makes, and the main driver of
// Vercel's Fluid Active CPU usage (see api/kv.js's own comment on
// keyPrefixes.js for the other half of that fix). Widened from 8s to 15s
// to cut invocation count by nearly half; new-job/stand-down pushes are
// still instant regardless of this value — this only affects how quickly
// everything else (another operator's edits, closed jobs, ETA updates,
// SLA state) shows up on a board that isn't the one making the change.
const BOARD_POLL_MS = 15000;
const ZONES_KEY = "ops:zones";
const SITES_KEY = "ops:sites";
// Private pilot — see isDanLogin below. Patrol Sites & Run Sheets is only
// built out for one login right now, not every manager.
const RUN_SHEETS_KEY = "ops:runSheets";
// A Google-Maps-drawn area (center + radius) layered onto an existing
// zone name from `zones` — keyed by that name, not a separate zone list
// of its own, so "region" and "run/zone" stay the one concept the user
// asked for. If a zone is renamed via the (shared, non-pilot) Runs/zones
// editor, its area here goes stale under the old name until re-saved —
// an accepted gap while this stays a single-login pilot.
const ZONE_AREAS_KEY = "ops:zoneAreas";
// A shared start/finish geofence for a run/zone's patrolmen — same
// upsert-by-zoneName shape as ZONE_AREAS_KEY above, just a point+radius
// instead of a drawn polygon. Read directly by api/patrol-runs.js to gate
// starting/finishing a Run Sheet, not through this generic Dan-only path.
const RUN_START_POINTS_KEY = "ops:runStartPoints";
// Mirrors Guard Platform's rate_templates/rate_template_lines and
// rate_rules — see api/_lib/payRates.js for how a template's lines are
// applied and a rule resolved. Two separate keys, add/update/remove by
// id, same shape as INCIDENT_TEMPLATES_KEY below.
const PAY_RATE_TEMPLATES_KEY = "ops:payRateTemplates";
const PAY_RATE_RULES_KEY = "ops:payRateRules";
// The contracted, visited-on-a-recurring-basis sites — their own record
// (customer, address, notes, region, geofence, patrol schedule), kept
// entirely separate from `ops:sites` above, which is alarm-response/
// ad-hoc dispatch sites that every Control Room/Manager session reads
// and writes today. Two different kinds of "site" with different
// lifecycles, not one list wearing two hats.
const PERMANENT_PATROL_SITES_KEY = "ops:permanentPatrolSites";
// Custom incident report templates (Control Room pilot, Dan-only, same
// reasoning as PERMANENT_PATROL_SITES_KEY above) — each one is a name, a
// list of questions (text + answer type), and the permanent patrol site
// ids it's assigned to. Nothing patrolman-facing reads this yet; this is
// just the build/manage side.
const INCIDENT_TEMPLATES_KEY = "ops:incidentTemplates";
// Which Mon-Sun weeks Dan has hit "Publish" on in the new Schedule
// preview. Deliberately just a marker Dan can see — it does NOT gate
// what the patrolman app shows (that still reads every roster entry the
// moment it's added, same as always). Turning this into a real
// draft/publish workflow would mean changing that patrolman-side lookup,
// which was explicitly ruled out for now.
const PUBLISHED_WEEKS_KEY = "ops:publishedWeeks";
const PAY_ADJUSTMENTS_KEY = "ops:payAdjustments";
const PAY_PERIOD_STATUS_KEY = "ops:payPeriodStatus";
const ROSTER_KEY = "ops:roster";
const LOGO_KEY = "ops:logo";
const COMPANY_NAME_KEY = "ops:companyName";
const DEFAULT_COMPANY_NAME = "Ausgroup";
const OUTCOME_PHRASES_KEY = "ops:outcomePhrases";
const MONITORING_COMPANIES_KEY = "ops:monitoringCompanies";
const BUREAUS_KEY = "ops:bureaus";
const RESPONSE_RATE_KEY = "ops:responseRate";
const BUREAU_RATES_KEY = "ops:bureauRates";
const MONITORING_RATES_KEY = "ops:monitoringRates";
const PUBLIC_HOLIDAYS_KEY = "ops:publicHolidays";
// NSW public holidays, used by the weekend/holiday SLA bucket below —
// a starting list only (2026-2027). There's no reliable government feed
// left to auto-fetch this from: the old federal data.gov.au dataset was
// discontinued and only ever covered up to 2025. Add, remove, or correct
// dates from Manager > Roster as NSW's calendar is gazetted each year —
// excludes the NSW "Bank Holiday" (banks only, not a general public
// holiday everyone else observes).
const DEFAULT_PUBLIC_HOLIDAYS = [
  { date: "2026-01-01", name: "New Year's Day" },
  { date: "2026-01-26", name: "Australia Day" },
  { date: "2026-04-03", name: "Good Friday" },
  { date: "2026-04-04", name: "Easter Saturday" },
  { date: "2026-04-05", name: "Easter Sunday" },
  { date: "2026-04-06", name: "Easter Monday" },
  { date: "2026-04-25", name: "Anzac Day" },
  { date: "2026-04-27", name: "Anzac Day (additional day)" },
  { date: "2026-06-08", name: "King's Birthday" },
  { date: "2026-10-05", name: "Labour Day" },
  { date: "2026-12-25", name: "Christmas Day" },
  { date: "2026-12-26", name: "Boxing Day" },
  { date: "2026-12-28", name: "Christmas (additional day)" },
  { date: "2027-01-01", name: "New Year's Day" },
  { date: "2027-01-26", name: "Australia Day" },
  { date: "2027-03-26", name: "Good Friday" },
  { date: "2027-03-27", name: "Easter Saturday" },
  { date: "2027-03-28", name: "Easter Sunday" },
  { date: "2027-03-29", name: "Easter Monday" },
  { date: "2027-04-25", name: "Anzac Day" },
  { date: "2027-04-26", name: "Anzac Day (additional day)" },
  { date: "2027-06-14", name: "King's Birthday" },
  { date: "2027-10-04", name: "Labour Day" },
  { date: "2027-12-25", name: "Christmas Day" },
  { date: "2027-12-26", name: "Boxing Day" },
  { date: "2027-12-27", name: "Christmas (additional day)" },
  { date: "2027-12-28", name: "Christmas (additional day)" },
];
// Each phrase has a short `name` (what patrolmen see on the tappable
// chip — easy to scan/judge at a glance) and the full `text` that's
// actually inserted into the outcome field. Seed list is editable
// afterwards from Manager > Standard Phrases.
const DEFAULT_OUTCOME_PHRASES = [
  { id: "p1", name: "All secure", text: "All secure, nothing to report." },
  { id: "p2", name: "False alarm — sensor fault", text: "Premises secure, false alarm — sensor fault suspected." },
  { id: "p3", name: "No forced entry", text: "No sign of forced entry, premises secure on departure." },
  { id: "p4", name: "Door/window open — secured", text: "Door/window found open — secured on departure." },
  { id: "p5", name: "Alarm reset", text: "Alarm reset, premises secure on departure." },
  { id: "p6", name: "Keyholder attended", text: "Client/keyholder attended and secured premises." },
  { id: "p7", name: "No access — keyholder unreachable", text: "Unable to gain access — keyholder not contactable." },
  { id: "p8", name: "Police attended", text: "Police attended — no further action required." },
];

// A load of a "seed with a default on first use" key (zones, sites,
// public holidays, outcome phrases) throws the same way whether the key
// was genuinely never set (404 — safe to seed) or the read simply failed
// (network blip, cold start, a transient Supabase error — 5xx). Treating
// those alike caused a real incident: a failed sites read got seeded with
// the empty default and persisted, wiping out sites that really were
// there. Only a confirmed 404 means "nothing stored yet".
function isMissingKeyError(e) {
  return e?.status === 404;
}

// Client-side mirror of applySitesOp in api/kv.js, used only to update
// local state instantly (so e.g. a just-added site is immediately
// findable in `sites` without waiting on a round trip) while the server
// call for the same op is in flight — the server's response is still
// what gets kept (see persistSites), this is a rendering nicety only.
function applySitesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.site];
    case "addMany": return [...current, ...payload.sites];
    case "update": return current.map((s) => (s.id === payload.id ? { ...payload.site, id: payload.id } : s));
    case "remove": return current.filter((s) => s.id !== payload.id);
    case "renameRun": return current.map((s) => (s.run === payload.oldName ? { ...s, run: payload.newName } : s));
    case "clearRunForZone": return current.map((s) => (s.run === payload.zone ? { ...s, run: "Unassigned" } : s));
    case "clearAll": return [];
    default: return current;
  }
}

// Same idea as applySitesOpLocal, for Run Sheets — mirrors applyRunSheetsOp
// in api/kv.js for an instant local preview; the server's response is what
// actually sticks.
function applyRunSheetsOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.runSheet];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.runSheet, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    default: return current;
  }
}

// Same idea as applyRunSheetsOpLocal, for a zone's mapped area — mirrors
// applyZoneAreasOp in api/kv.js. Upserts by zoneName since there's at
// most one area per zone.
function applyZoneAreasOpLocal(current, op, payload) {
  switch (op) {
    case "set": {
      const idx = current.findIndex((z) => z.zoneName === payload.zoneArea.zoneName);
      return idx === -1 ? [...current, payload.zoneArea] : current.map((z, i) => (i === idx ? payload.zoneArea : z));
    }
    case "remove": return current.filter((z) => z.zoneName !== payload.zoneName);
    default: return current;
  }
}

// Same idea as applyZoneAreasOpLocal, for a run/zone's shared
// start/finish point — mirrors applyRunStartPointsOp in api/kv.js.
function applyRunStartPointsOpLocal(current, op, payload) {
  switch (op) {
    case "set": {
      const idx = current.findIndex((p) => p.zoneName === payload.point.zoneName);
      return idx === -1 ? [...current, payload.point] : current.map((p, i) => (i === idx ? payload.point : p));
    }
    case "remove": return current.filter((p) => p.zoneName !== payload.zoneName);
    default: return current;
  }
}

// Same idea as applyRunSheetsOpLocal, for Permanent Patrol Sites —
// mirrors applyPermanentPatrolSitesOp in api/kv.js.
function applyPermanentPatrolSitesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.record];
    case "addMany": return [...current, ...payload.records];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.record, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    default: return current;
  }
}

// Same idea again, for Incident Templates — mirrors applyIncidentTemplatesOp
// in api/kv.js.
function applyIncidentTemplatesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.record];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.record, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    default: return current;
  }
}

// Same idea again, for Pay Rate Templates and Rules — mirrors
// applyPayRateTemplatesOp / applyPayRateRulesOp in api/kv.js.
function applyPayRateTemplatesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.record];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.record, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    default: return current;
  }
}
function applyPayRateRulesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.record];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.record, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    default: return current;
  }
}

// Same idea again, for published weeks — a flat list of { weekStart,
// publishedAt }, keyed by weekStart rather than an id.
function applyPublishedWeeksOpLocal(current, op, payload) {
  switch (op) {
    case "add": return current.some((w) => w.weekStart === payload.weekStart) ? current : [...current, { weekStart: payload.weekStart, publishedAt: payload.publishedAt }];
    case "remove": return current.filter((w) => w.weekStart !== payload.weekStart);
    default: return current;
  }
}

// Mirrors applyPayAdjustmentsOp in api/kv.js — see that file for the
// authoritative version; this is just so the UI updates instantly
// without waiting on the round trip.
function applyPayAdjustmentsOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.adjustment];
    case "update": return current.map((a) => (a.id === payload.id ? { ...payload.adjustment, id: payload.id } : a));
    case "remove": return current.filter((a) => a.id !== payload.id);
    default: return current;
  }
}
function applyPayPeriodStatusOpLocal(current, op, payload) {
  if (op !== "set") return current;
  const idx = current.findIndex((s) => s.patrolmanLoginName === payload.patrolmanLoginName && s.periodStart === payload.periodStart);
  const row = { patrolmanLoginName: payload.patrolmanLoginName, periodStart: payload.periodStart, periodEnd: payload.periodEnd, paid: !!payload.paid, paidDate: payload.paid ? (payload.paidDate || new Date().toISOString()) : null };
  return idx === -1 ? [...current, row] : current.map((s, i) => (i === idx ? row : s));
}

// Patrol Sites & Run Sheets is a private pilot right now — one manager
// login, not every manager, and not Control Room — so this is checked
// wherever that feature's nav, data loading, or persistence would
// otherwise run. Mirrors the same single-login precedent already used
// for "Reset test data" (see ManagerView). Centralized here, rather than
// re-inlining the comparison at each call site, so widening (or
// removing) the pilot later is a one-line change.
function isDanLogin(session) {
  return !!session && session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

// Same idea as applySitesOpLocal, for Bureaus/Monitoring companies —
// mirrors applyNameListOp in api/kv.js closely enough for an instant local
// preview; the server's de-duped/sorted response is what actually sticks.
function applyNameListOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.name];
    case "addMany": return [...current, ...payload.names];
    case "remove": return current.filter((n) => n !== payload.name);
    default: return current;
  }
}

// Same idea as applySitesOpLocal, for Standard Phrases — mirrors
// applyPhrasesOp in api/kv.js for an instant local preview; the server's
// response is what actually sticks.
function applyPhrasesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.phrase];
    case "update": return current.map((p) => (p.id === payload.id ? { ...payload.phrase, id: payload.id } : p));
    case "remove": return current.filter((p) => p.id !== payload.id);
    default: return current;
  }
}

// Same idea as applySitesOpLocal, for Runs/Zones — mirrors applyZonesOp in
// api/kv.js for an instant local preview; the server's response is what
// actually sticks.
function applyZonesOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.name];
    case "rename": return current.map((z) => (z === payload.oldName ? payload.newName : z));
    case "remove": return current.filter((z) => z !== payload.name);
    default: return current;
  }
}

// Same idea as applySitesOpLocal, for the Roster — mirrors applyRosterOp
// in api/kv.js closely enough for an instant local preview, including its
// bulk import merge; the server's response (with the real created/updated
// counts) is what actually sticks.
function applyRosterOpLocal(current, op, payload) {
  switch (op) {
    case "add": return [...current, payload.entry];
    case "update": return current.map((r) => (r.id === payload.id ? { ...payload.entry, id: payload.id } : r));
    case "remove": return current.filter((r) => r.id !== payload.id);
    case "importRows": {
      const working = current.slice();
      const keyOf = (r) => `${r.date}|${String(r.run || "").toLowerCase()}|${String(r.patrolmanName || "").toLowerCase()}`;
      const indexByKey = new Map(working.map((r, idx) => [keyOf(r), idx]));
      (payload.rows || []).forEach((row) => {
        const k = keyOf(row);
        const idx = indexByKey.get(k);
        if (idx !== undefined) working[idx] = { ...working[idx], ...row };
        else { working.push({ id: `roster_tmp_${Math.random().toString(36).slice(2, 8)}`, ...row }); indexByKey.set(k, working.length - 1); }
      });
      return working;
    }
    default: return current;
  }
}

function makePhraseId() {
  return `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Loaded phrases might still be in the old plain-string format from
// before names existed — upgrade them on the fly rather than losing them.
function normalizePhrase(p) {
  if (typeof p === "string") return { id: makePhraseId(), name: p.length > 40 ? `${p.slice(0, 40)}…` : p, text: p };
  return p;
}

// Detects a new deploy while a tab is left open, so a shift-long session
// doesn't silently run stale code — this only starts reporting once a tab
// actually reloads onto the build that has it. Vite content-hashes the
// built entry script's filename, and
// index.html references it by name — so a changed filename after a
// no-cache refetch of index.html means a new build is live. In dev this
// only ever compares "/src/main.jsx" to itself, so it never fires there.
const UPDATE_CHECK_MS = 5 * 60 * 1000;

function currentEntryScriptSrc() {
  const entry = Array.from(document.querySelectorAll("script[src]")).find(
    (s) => s.src.includes("/assets/index-") || s.src.includes("/src/main.jsx")
  );
  return entry ? entry.getAttribute("src") : null;
}

async function fetchLatestEntryScriptSrc() {
  try {
    const res = await fetch("/index.html", { cache: "no-store" });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/<script[^>]+src="([^"]+)"[^>]*><\/script>/);
    return match ? match[1] : null;
  } catch (e) {
    return null;
  }
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// dd-mm-yy, for downloaded filenames — todayISO() above stays yyyy-mm-dd
// since <input type="date"> requires that format.
function todayDDMMYY() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getFullYear()).slice(-2)}`;
}

// Today's roster date (see rosterDateFor in reportUtils.js for the
// 6am-rollover reasoning — this is just that same logic applied to "now"
// instead of an arbitrary job's dispatch time).
function rosterDateISO() {
  return rosterDateFor(new Date().toISOString());
}

// Calendar-date arithmetic (local time, midnight) for the next-week
// roster reminder below — deliberately separate from rosterDateISO's own
// 6am-rollover logic above, which is about which shift a job belongs to,
// not which calendar week a roster upload covers.
function mondayOfWeek(d) {
  const daysSinceMonday = (d.getDay() + 6) % 7; // Mon=0 ... Sun=6
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysSinceMonday);
}
// Preserves time-of-day (via setDate, not a reconstructed y/m/d Date,
// which would silently reset hours/minutes to midnight) — nextWeekRosterGap
// below shifts a 1pm deadline by ±7 days and depends on it staying 1pm.
function addDays(d, n) {
  const copy = new Date(d);
  copy.setDate(copy.getDate() + n);
  return copy;
}
function dateOnlyISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Next week's Monday-Sunday roster is supposed to be uploaded by Friday
// 1pm — this app has repeatedly gone into a week with the roster never
// uploaded at all, noticed only once jobs start dispatching with no one
// rostered. Returns the date range to nag about once that deadline has
// passed and no roster entries exist yet for any day in it; null
// otherwise (including once it's been uploaded, or once we're more than
// a week past the deadline — by then it's that week's own problem to
// notice, not this reminder's).
function nextWeekRosterGap(now, roster) {
  // Anchored to the most recently passed Friday-1pm checkpoint, not to
  // "this calendar week's Monday" — anchoring to the week would make the
  // target window jump forward the instant that week actually starts,
  // going quiet for several days right as an unrostered week goes live
  // (exactly when this is supposed to help most). Walking back to
  // whichever Friday's deadline we're still inside keeps the same target
  // week in view continuously from that Friday through the following one.
  let fridayDeadline = addDays(mondayOfWeek(now), 4);
  fridayDeadline.setHours(13, 0, 0, 0);
  if (now < fridayDeadline) fridayDeadline = addDays(fridayDeadline, -7);
  const targetMonday = addDays(fridayDeadline, 3);
  const targetSunday = addDays(targetMonday, 6);
  const stopNaggingAt = addDays(fridayDeadline, 7); // the next Friday's own checkpoint
  if (now >= stopNaggingAt) return null;

  const targetMondayISO = dateOnlyISO(targetMonday);
  const targetSundayISO = dateOnlyISO(targetSunday);
  const hasAnyEntry = roster.some((r) => r.date >= targetMondayISO && r.date <= targetSundayISO);
  if (hasAnyEntry) return null;

  const fmt = (d) => d.toLocaleDateString("en-AU", { day: "2-digit", month: "short" });
  // Compared as plain calendar dates, not full timestamps — targetMonday
  // carries fridayDeadline's 1pm time-of-day (addDays preserves it), which
  // would otherwise leave "overdue" false for the first 13 hours of the
  // very week it's supposed to flag as already underway.
  return { mondayLabel: fmt(targetMonday), sundayLabel: fmt(targetSunday), overdue: dateOnlyISO(now) >= targetMondayISO };
}

// Simple yes/no for the Dashboard's "This week's roster" stat card —
// unlike nextWeekRosterGap above (which nags about next week once a
// Friday deadline passes), this just checks the current calendar week has
// at least one entry, with no deadline logic of its own.
function thisWeekRosterUploaded(now, roster) {
  const monday = mondayOfWeek(now);
  const sunday = addDays(monday, 6);
  const mondayISO = dateOnlyISO(monday);
  const sundayISO = dateOnlyISO(sunday);
  return roster.some((r) => r.date >= mondayISO && r.date <= sundayISO);
}

/* ---------------------------------------------------------------
   HELPERS
---------------------------------------------------------------- */

// Public holidays affect which bucket below applies — kept as a plain
// module-level set rather than threaded through every jobTiming() call
// site (a dozen-plus, scattered across small stateless helpers and
// components) as a prop, since it only changes when a manager edits the
// list on the Roster screen; every call site already re-renders within
// seconds anyway (the 15s clock tick, or any job update).
let holidayDateSet = new Set();
function setHolidayDates(dates) {
  holidayDateSet = new Set(dates);
}

// SLA minutes depend on both the day of week and time of day:
//   Mon-Fri 06:00-18:00 -> 90          Mon-Fri 18:00-06:00 -> 45
//   Weekend/holiday 06:00-18:00 -> 60  Weekend/holiday 18:00-06:00 -> 45
function slaWindowMinutes(date) {
  const day = date.getDay(); // 0 = Sunday ... 6 = Saturday
  const isWeekendOrHoliday = day === 0 || day === 6 || holidayDateSet.has(isoDateOnly(date));
  const isDayShift = date.getHours() >= 6 && date.getHours() < 18;
  if (isWeekendOrHoliday) return isDayShift ? 60 : 45;
  return isDayShift ? 90 : 45;
}

// Key pickup/drop-off jobs carry a "do this by HH:MM" deadline instead of
// an SLA — combined with the dispatch date here, rolling over to the next
// day if the chosen time has already passed today (e.g. dispatched at
// 19:00 with a "18:00" deadline means tomorrow's 18:00, not one already
// five hours gone).
function computeDueBy(timeStr, dispatchDate) {
  if (!timeStr) return null;
  const [h, m] = timeStr.split(":").map(Number);
  const d = new Date(dispatchDate);
  d.setHours(h, m, 0, 0);
  if (d <= dispatchDate) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

function keyJobRemaining(job, now) {
  if (!job.dueBy) return null;
  return Math.round((new Date(job.dueBy) - now) / 60000);
}

function patrolProgress(job) {
  // Only a patrol pass that has its own offsite time counts as completed —
  // an entry still missing one is the patrolman's currently-in-progress
  // pass (onsite, outcome not yet submitted), not a finished patrol.
  return { completed: (job.patrolLogs || []).filter((p) => p.offsiteTime).length, required: job.patrolsRequired || 0 };
}

function minutesSince(iso, now) {
  return Math.floor((now - new Date(iso).getTime()) / 60000);
}

function mapsUrl(address) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

function mapsUrlLatLon(lat, lon) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}

// Chrome (and most other browsers) silently block a plain <a> or
// window.open() navigation straight to a data: URL — a security measure
// against phishing via disguised data URLs — so a normal link/click to a
// base64 photo just does nothing. Opening a blank tab first and writing
// the image into that document as an <img> src sidesteps the restriction
// entirely, since it's no longer a top-level navigation to a data: URL.
function openDataUrlImage(dataUrl) {
  const win = window.open();
  if (!win) return; // popup blocked — nothing more we can do
  win.document.write(
    `<title>Attendance photo</title><body style="margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh;"><img src="${dataUrl}" style="max-width:100%;max-height:100vh;object-fit:contain;"></body>`
  );
  win.document.close();
}

// The full-resolution original is never embedded in the page (unlike the
// compressed dataUrl copy above) — only reachable through a signed link
// minted on demand (see fetchOriginalPhotoUrl), since a saved link would
// eventually expire. The blank tab is opened synchronously, before the
// signed-URL fetch, so this still counts as a direct response to the
// click and popup blockers don't step in.
async function openOriginalPhoto(path, showToast) {
  const win = window.open();
  const url = await fetchOriginalPhotoUrl(path);
  if (!url) {
    if (win) win.close();
    showToast?.("Couldn't load the original photo — try again.", "error");
    return;
  }
  if (win) win.location.href = url;
}

// Free, key-less embedded map snapshot (OpenStreetMap's own official
// embed endpoint) showing a pin at the given point — used for the
// onsite/offsite "map snap" in Control Room. The Google Maps link next
// to it is still there for turn-by-turn / satellite view.
function osmEmbedUrl(lat, lon, delta = 0.006) {
  const bbox = [lon - delta, lat - delta, lon + delta, lat + delta].join("%2C");
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${lat}%2C${lon}`;
}

function MapSnap({ lat, lon }) {
  return (
    <iframe
      title="Location map"
      src={osmEmbedUrl(lat, lon)}
      style={{ width: 260, height: 150, border: "1px solid var(--border)", borderRadius: 6 }}
      loading="lazy"
    />
  );
}

// Appended to job.activityLog by every Control Room action so there's a
// full audit trail of who did what and when.
function logEntry(session, action, detail = "") {
  return { ts: new Date().toISOString(), actorLoginName: session.loginName, actorName: session.displayName, action, detail };
}

// <input type="datetime-local"> takes/returns a naive "local time" string
// with no timezone info — these convert to/from the ISO strings jobs
// store, using the browser's own local timezone both ways.
function toLocalInputValue(iso) {
  if (!iso) return "";
  return `${isoDateOnly(iso)}T${isoTimeOnly(iso)}`;
}
function fromLocalInputValue(value) {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function jobTiming(job, now) {
  const dispatched = new Date(job.dispatchTime);
  const slaMin = slaWindowMinutes(dispatched);
  const elapsed = job.onsiteTime
    ? Math.floor((new Date(job.onsiteTime) - dispatched) / 60000)
    : minutesSince(job.dispatchTime, now);
  const remaining = slaMin - elapsed;
  let level = "ok";
  if (remaining <= 0) level = "breach";
  else if (remaining <= 15) level = "warn";
  return { slaMin, elapsed, remaining, level };
}

// The ETA field is free text (see EtaModal) — this pulls out the first
// number in it and treats it as minutes, e.g. "60 minutes" or "90mins —
// stuck in traffic" both give 90. Returns null when nothing parses (a
// patrolman who typed "on my way now" with no number, for instance),
// since there's nothing to count down to in that case.
function parseEtaMinutes(eta) {
  if (!eta?.label) return null;
  const m = /(\d+)/.exec(eta.label);
  return m ? parseInt(m[1], 10) : null;
}

// Minutes remaining until the patrolman's stated ETA, counted from the
// moment they acknowledged — negative once that ETA has passed. Distinct
// from jobTiming's SLA countdown: this tracks what the patrolman actually
// told Control Room to expect, not the site's contracted response window.
function etaCountdown(job, now) {
  const etaMinutes = parseEtaMinutes(job.eta);
  if (etaMinutes === null || !job.acknowledgedAt) return null;
  const deadline = new Date(job.acknowledgedAt).getTime() + etaMinutes * 60000;
  return Math.round((deadline - now) / 60000);
}

function beep(pattern = [880]) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    let t = ctx.currentTime;
    pattern.forEach((freq) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.18, t + 0.02);
      gain.gain.linearRampToValueAtTime(0.001, t + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.24);
      t += 0.28;
    });
  } catch (e) {
    /* audio not available */
  }
}

function getCurrentLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
    );
  });
}

function formatLocation(loc) {
  if (!loc) return "";
  return `${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}`;
}

// Each photo is already resized to PREVIEW_MAX_W wide and compressed to
// PREVIEW_QUALITY below (see watermarkPhoto) before it's stored — so this
// cap exists only to stay clear of Vercel's 4.5MB request/response
// ceiling on the job photos save, not because a handful of photos is
// expensive on its own.
const MAX_ATTENDANCE_PHOTOS = 20;

// Deliberately small — this is only ever the quick-glance preview shown
// inline in the app and in report PDFs/emails now that the untouched,
// full-resolution original is separately kept in Supabase Storage (see
// uploadOriginalPhoto) and reachable via "View original" whenever the
// sharper copy is actually needed. Every view of this preview still gets
// served through a Vercel function (unlike the original, which bypasses
// it entirely), so its size directly drives Vercel's own bandwidth —
// smaller here means real headroom there.
const PREVIEW_MAX_W = 360;
const PREVIEW_QUALITY = 0.55;

// Loads `file` pre-scaled to at most maxW wide wherever the browser
// supports it, instead of always materializing the full-resolution photo
// in memory first. Modern phone cameras produce 30-200MP photos; decoding
// one of those in full before shrinking it is what was throwing "low
// memory" errors on some devices, regardless of how much RAM/storage the
// phone actually has — createImageBitmap's resize options let the decoder
// skip that full-resolution step. Falls back to the old FileReader+Image
// path (which does need the full decode) on browsers without it.
async function loadScaledBitmap(file, maxW) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { resizeWidth: maxW, resizeQuality: "medium" });
    } catch (err) {
      // unsupported format/options on this browser — fall through below
    }
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function watermarkPhoto(file, label, location, locationName) {
  const bitmap = await loadScaledBitmap(file, PREVIEW_MAX_W);
  const scale = Math.min(1, PREVIEW_MAX_W / bitmap.width);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, w, h);
  if (typeof bitmap.close === "function") bitmap.close();
  const locationText = locationName || formatLocation(location);
  const lines = [
    `${label}  ·  ${new Date().toLocaleString("en-AU", { hour12: false })}`,
    locationText ? `📍 ${locationText}` : "📍 Location unavailable",
  ];
  ctx.font = "12px ui-monospace, monospace";
  const textW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const boxH = lines.length * 16 + 8;
  ctx.fillStyle = "rgba(0,0,0,0.62)";
  ctx.fillRect(0, h - boxH, textW + 16, boxH);
  ctx.fillStyle = "#F5A623";
  lines.forEach((line, i) => ctx.fillText(line, 8, h - boxH + 16 * (i + 1)));
  return {
    dataUrl: canvas.toDataURL("image/jpeg", PREVIEW_QUALITY),
    ts: new Date().toISOString(),
    location: location ? { lat: location.lat, lon: location.lon } : null,
    locationName: locationName || null,
  };
}

// A gallery pick is deliberately left plain — no burned-in timestamp/GPS
// overlay and no ts/location recorded on the record at all. Those fields
// exist to prove a patrolman was on site *right now*; stamping today's
// date and current GPS onto a photo that might be days old (or taken
// somewhere else entirely) would misrepresent it, not document it. Same
// resize/compression as watermarkPhoto, just without the canvas overlay.
async function resizePhotoPlain(file) {
  const bitmap = await loadScaledBitmap(file, PREVIEW_MAX_W);
  const scale = Math.min(1, PREVIEW_MAX_W / bitmap.width);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, w, h);
  if (typeof bitmap.close === "function") bitmap.close();
  return { dataUrl: canvas.toDataURL("image/jpeg", PREVIEW_QUALITY), ts: null, location: null, locationName: null };
}

function resizeLogo(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 240;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/* ---------------------------------------------------------------
   ROOT COMPONENT
---------------------------------------------------------------- */

export default function SentrylinePrototype() {
  const [session, setSession] = useState(() => restoreSession());
  const [jobs, setJobs] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [zones, setZones] = useState([]);
  const [sites, setSites] = useState([]);
  const [sitesLoaded, setSitesLoaded] = useState(false);
  const [runSheets, setRunSheets] = useState([]);
  const [zoneAreas, setZoneAreas] = useState([]);
  const [permanentPatrolSites, setPermanentPatrolSites] = useState([]);
  const [incidentTemplates, setIncidentTemplates] = useState([]);
  const [publishedWeeks, setPublishedWeeks] = useState([]);
  const [payAdjustments, setPayAdjustments] = useState([]);
  const [payPeriodStatus, setPayPeriodStatus] = useState([]);
  const [runStartPoints, setRunStartPoints] = useState([]);
  const [payRateTemplates, setPayRateTemplates] = useState([]);
  const [payRateRules, setPayRateRules] = useState([]);
  const [roster, setRoster] = useState([]);
  const [outcomePhrases, setOutcomePhrases] = useState([]);
  const [monitoringCompanies, setMonitoringCompanies] = useState([]);
  const [bureaus, setBureaus] = useState([]);
  const [responseRate, setResponseRate] = useState(DEFAULT_RESPONSE_RATE);
  const [bureauRates, setBureauRates] = useState({});
  const [monitoringRates, setMonitoringRates] = useState({});
  const [publicHolidays, setPublicHolidays] = useState([]);
  const [logoUrl, setLogoUrl] = useState("");
  const [companyName, setCompanyName] = useState(DEFAULT_COMPANY_NAME);
  const [now, setNow] = useState(Date.now());
  const [banner, setBanner] = useState(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // null | "inactivity" | "sessionLimit" | "superseded" | "expired" — why
  // the Login screen is showing a "you were signed out" banner, if at all.
  const [logoutReason, setLogoutReason] = useState(null);
  const [toast, setToast] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const prevJobsRef = useRef([]);
  // Tracks the server's updated_at for ops:jobs so the poll below can ask
  // "anything new since this?" instead of re-fetching the whole board
  // every tick regardless — see BOARD_POLL_MS's own comment.
  const jobsUpdatedAtRef = useRef(null);
  const lastActivityRef = useRef(Date.now());
  // Mirrors `session` for the unauthorized-callback below, which is
  // registered once (empty dependency array) and would otherwise only
  // ever see the session from that first render — see its own comment.
  const sessionRef = useRef(session);
  useEffect(() => { sessionRef.current = session; }, [session]);
  const toastTimerRef = useRef(null);

  const showToast = useCallback((text, type = "success") => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ text, type });
    toastTimerRef.current = setTimeout(() => setToast(null), 2200);
  }, []);

  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); }, []);

  const showConfirm = useCallback((message, onConfirm, opts = {}) => {
    setConfirmState({ message, onConfirm, ...opts });
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  // Runs regardless of role or sign-in state — anyone with the tab left
  // open across a deploy should get prompted, not just signed-in users.
  useEffect(() => {
    const baseline = currentEntryScriptSrc();
    if (!baseline) return;
    let cancelled = false;
    async function check() {
      const latest = await fetchLatestEntryScriptSrc();
      if (!cancelled && latest && latest !== baseline) setUpdateAvailable(true);
    }
    // Also check right away rather than only after the first interval
    // elapses — otherwise anyone who loads a stale cached index.html and
    // closes the app again within UPDATE_CHECK_MS never finds out, every
    // single time they reopen it.
    check();
    const t = setInterval(check, UPDATE_CHECK_MS);
    function onVisible() {
      if (document.visibilityState === "visible") check();
    }
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Auto sign out Control Room after 30 minutes with no activity, or after
  // MAX_SESSION_MS of continuous sign-in regardless of activity — the
  // latter is a hard cap independent of the inactivity timer, for an
  // account/terminal simply left signed in across a shift change (a busy
  // board gets touched often enough to never trip the 30-minute inactivity
  // check, so that alone won't catch it). session.iat (the token's own
  // issued-at claim) is the sign-in anchor, not a separately tracked
  // timestamp, so this works the same right after login or after a
  // restored session following a page reload. The server enforces the
  // same 12-hour cap independently (see OPERATOR_MAX_SESSION_MS in
  // api/_lib/auth.js) as a backstop for a tab whose own timer here never
  // gets a chance to run (e.g. backgrounded/throttled).
  useEffect(() => {
    if (!session || session.role !== "operator") return;
    const markActivity = () => { lastActivityRef.current = Date.now(); };
    const events = ["mousemove", "mousedown", "keydown", "touchstart", "scroll"];
    events.forEach((e) => window.addEventListener(e, markActivity));
    markActivity();

    const INACTIVITY_LIMIT_MS = 30 * 60 * 1000;
    const MAX_SESSION_MS = 12 * 60 * 60 * 1000;
    const signedInAtMs = session.iat ? session.iat * 1000 : Date.now();
    const check = setInterval(async () => {
      const inactiveTooLong = Date.now() - lastActivityRef.current >= INACTIVITY_LIMIT_MS;
      const sessionTooLong = Date.now() - signedInAtMs >= MAX_SESSION_MS;
      if (!inactiveTooLong && !sessionTooLong) return;
      disableJobAlerts();
      apiLogout();
      setSession(null);
      setLogoutReason(inactiveTooLong ? "inactivity" : "sessionLimit");
    }, 30000);

    return () => {
      events.forEach((e) => window.removeEventListener(e, markActivity));
      clearInterval(check);
    };
  }, [session]);

  const handleSignOut = useCallback(async () => {
    // Signing out should stop job alerts landing on this device
    // immediately, not just once someone else eventually logs in on this
    // same account elsewhere.
    disableJobAlerts();
    apiLogout();
    setSession(null);
  }, []);

  // Wire up forced sign-out if any authenticated request ever comes back
  // 401 — auth.js already clears the stored token. `reason` is "superseded"
  // when this same account has since logged in elsewhere — the server's
  // already cleared this account's push subscriptions at that point (see
  // claimActiveSession), so disableJobAlerts() here is just tidying up this
  // device's own local registration for a device that's genuinely been
  // replaced. A plain expired token is different: the board polls
  // regardless of whether the session is still valid, so an ordinary
  // 24-hour token expiry fires this constantly for a patrolman who's simply
  // left the app open across a shift — disableJobAlerts() must NOT run for
  // that case, or their phone silently stops getting job alerts the moment
  // the token times out, with no indication anything's wrong, until they
  // happen to explicitly sign back in. The still-possessed device should
  // keep getting alerts right up until it's actually superseded or signed
  // out on purpose.
  useEffect(() => {
    setOnUnauthorized((reason) => {
      // A request already in flight when a deliberate sign-out fires (idle
      // timeout, the 12-hour hard cap, a manual sign-out) can still land
      // its own 401 afterwards, using a token that's already been cleared
      // — this callback is global and would otherwise treat that stale
      // 401 as a fresh sign-out event too, clobbering an already-set,
      // more specific reason ("sessionLimit", say) with the generic
      // "expired" fallback. Once there's no session left to sign out of,
      // any further 401 has nothing new to report.
      if (!sessionRef.current) return;
      // "sessionLimit" here is the server's own enforcement of the same
      // 12-hour cap the effect below already checks client-side — a
      // backstop for a tab whose own timer got throttled or never ran
      // (see OPERATOR_MAX_SESSION_MS's comment in api/_lib/auth.js).
      if (reason === "superseded" || reason === "sessionLimit") disableJobAlerts();
      setSession(null);
      setLogoutReason(reason === "superseded" || reason === "sessionLimit" ? reason : "expired");
    });
  }, []);

  // Load jobs, accounts, zones, sites, roster — all require a session now,
  // so these wait for one instead of loading unconditionally at mount.
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const res = await window.storage.getIfChanged(JOBS_KEY);
        if (res && res.value) {
          const parsed = JSON.parse(res.value);
          setJobs(parsed);
          prevJobsRef.current = parsed;
          jobsUpdatedAtRef.current = res.updatedAt || null;
        }
      } catch (e) { /* nothing stored yet */ }
    })();
  }, [session]);

  // Load accounts (server seeds default accounts on a genuinely empty
  // database the first time this is called — see api/accounts.js).
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const existing = await listAccounts();
        setAccounts(existing);
      } catch (e) { console.error(e); }
      setAccountsLoaded(true);
    })();
  }, [session]);

  // Re-fetch accounts every few minutes so a Control Room/Manager tab left
  // open across a weekly roster re-import (PatrolmanRosterImport, which
  // updates each patrolman's `run` in place) doesn't keep dispatching new
  // jobs against last week's stale run — see NewJobForm's `assignee.run`.
  // Accounts change rarely and the payload is small, so this doesn't need
  // jobs' 8-second/conditional-fetch treatment.
  useEffect(() => {
    if (!session) return;
    const t = setInterval(async () => {
      try {
        setAccounts(await listAccounts());
      } catch (e) { /* ignore poll errors */ }
    }, 3 * 60 * 1000);
    return () => clearInterval(t);
  }, [session]);

  // Load or seed zones & sites (runs are named by the manager; sites are
  // demo data on first run, editable afterwards from Manager > Sites & runs)
  useEffect(() => {
    if (!session) return;
    (async () => {
      let z = [];
      let zMissing = false;
      try {
        const res = await window.storage.get(ZONES_KEY, true);
        if (res && res.value) z = JSON.parse(res.value);
      } catch (e) {
        if (isMissingKeyError(e)) zMissing = true;
        else console.error("Failed to load runs — leaving the in-memory list empty rather than risk overwriting what's stored.", e);
      }
      if (zMissing) {
        z = DEFAULT_ZONES;
        try { await window.storage.set(ZONES_KEY, JSON.stringify(z), true); } catch (e) { /* ignore */ }
      }
      setZones(z);

      let s = [];
      let sMissing = false;
      try {
        const res = await window.storage.get(SITES_KEY, true);
        if (res && res.value) s = JSON.parse(res.value);
      } catch (e) {
        if (isMissingKeyError(e)) sMissing = true;
        else console.error("Failed to load sites — leaving the in-memory list empty rather than risk overwriting what's stored.", e);
      }
      if (sMissing) {
        s = DEFAULT_SITES;
        try { await window.storage.set(SITES_KEY, JSON.stringify(s), true); } catch (e) { /* ignore */ }
      }
      setSites(s);
      setSitesLoaded(true);
    })();
  }, [session]);

  // Run Sheets, zone areas, patrol site details — all private pilot (see
  // isDanLogin's own comment), so these only ever load for that one
  // login; every other session never requests these keys at all, rather
  // than requesting them and just discarding a 403.
  useEffect(() => {
    if (!isDanLogin(session)) return;
    (async () => {
      try {
        const res = await window.storage.get(RUN_SHEETS_KEY);
        setRunSheets(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load run sheets.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(ZONE_AREAS_KEY);
        setZoneAreas(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load zone areas.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PERMANENT_PATROL_SITES_KEY);
        setPermanentPatrolSites(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load permanent patrol sites.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(RUN_START_POINTS_KEY);
        setRunStartPoints(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load run start points.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PAY_RATE_TEMPLATES_KEY);
        setPayRateTemplates(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load pay rate templates.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PAY_RATE_RULES_KEY);
        setPayRateRules(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load pay rate rules.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(INCIDENT_TEMPLATES_KEY);
        setIncidentTemplates(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load incident templates.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PUBLISHED_WEEKS_KEY);
        setPublishedWeeks(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load published weeks.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PAY_ADJUSTMENTS_KEY);
        setPayAdjustments(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load pay adjustments.", e);
      }
    })();
    (async () => {
      try {
        const res = await window.storage.get(PAY_PERIOD_STATUS_KEY);
        setPayPeriodStatus(res?.value ? JSON.parse(res.value) : []);
      } catch (e) {
        if (!isMissingKeyError(e)) console.error("Failed to load pay period status.", e);
      }
    })();
  }, [session]);

  // Load or seed public holidays (used by slaWindowMinutes' weekend/
  // holiday SLA bucket — see its comment). Editable afterwards from
  // Manager > Roster.
  useEffect(() => {
    if (!session) return;
    (async () => {
      let h = [];
      let hMissing = false;
      try {
        const res = await window.storage.get(PUBLIC_HOLIDAYS_KEY, true);
        if (res && res.value) h = JSON.parse(res.value);
      } catch (e) {
        if (isMissingKeyError(e)) hMissing = true;
        else console.error("Failed to load public holidays — leaving the in-memory list empty rather than risk overwriting what's stored.", e);
      }
      if (hMissing) {
        h = DEFAULT_PUBLIC_HOLIDAYS;
        try { await window.storage.set(PUBLIC_HOLIDAYS_KEY, JSON.stringify(h), true); } catch (e) { /* ignore */ }
      }
      setPublicHolidays(h);
      setHolidayDates(h.map((x) => x.date));
    })();
  }, [session]);

  // Load roster (dated run assignments — separate from a login's "current" run)
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const res = await window.storage.get(ROSTER_KEY, true);
        if (res && res.value) setRoster(JSON.parse(res.value));
      } catch (e) { /* nothing stored yet */ }
    })();
  }, [session]);

  // Load or seed the outcome quick-phrases patrolmen pick from when
  // submitting a job outcome (editable afterwards from Manager > Standard Phrases)
  useEffect(() => {
    if (!session) return;
    (async () => {
      let p = [];
      let needsResave = false;
      let readFailed = false;
      try {
        const res = await window.storage.get(OUTCOME_PHRASES_KEY, true);
        if (res && res.value) {
          const raw = JSON.parse(res.value);
          needsResave = raw.some((x) => typeof x === "string");
          p = raw.map(normalizePhrase);
        }
      } catch (e) {
        if (!isMissingKeyError(e)) {
          readFailed = true;
          console.error("Failed to load outcome phrases — falling back to the default set for display only; not overwriting what's actually stored.", e);
        }
      }
      if (p.length === 0) {
        // Unlike sites/zones/holidays, showing the wrong (default) phrases
        // for one session because of a failed read is harmless — a
        // patrolman can still type the outcome by hand — whereas showing
        // NO phrases at all on a job they're about to submit is a real
        // problem (this is exactly what happened: a patrolman on a flaky
        // field connection got a failed read and, before this, saw
        // nothing). So a failed read still falls back to the default list
        // locally; only a read that actually succeeded and came back
        // genuinely empty is safe to persist as the seeded default.
        p = DEFAULT_OUTCOME_PHRASES;
        needsResave = !readFailed;
      }
      if (needsResave) {
        try { await window.storage.set(OUTCOME_PHRASES_KEY, JSON.stringify(p), true); } catch (e) { /* ignore — will retry migrating next load */ }
      }
      setOutcomePhrases(p);
    })();
  }, [session]);

  // Load the Monitoring companies / Bureaus master lists (editable from
  // Manager > Monitoring & Bureau) — empty until a manager first adds or
  // imports something, unlike the other lists above, since there's no
  // sensible default set of client names to seed.
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const res = await window.storage.get(MONITORING_COMPANIES_KEY, true);
        if (res && res.value) setMonitoringCompanies(JSON.parse(res.value));
      } catch (e) { /* nothing stored yet */ }
      try {
        const res = await window.storage.get(BUREAUS_KEY, true);
        if (res && res.value) setBureaus(JSON.parse(res.value));
      } catch (e) { /* nothing stored yet */ }
      try {
        const res = await window.storage.get(RESPONSE_RATE_KEY, true);
        if (res && res.value) setResponseRate(JSON.parse(res.value));
      } catch (e) { /* not set yet — DEFAULT_RESPONSE_RATE stays in effect */ }
      try {
        const res = await window.storage.get(BUREAU_RATES_KEY, true);
        if (res && res.value) setBureauRates(JSON.parse(res.value));
      } catch (e) { /* nothing stored yet */ }
      try {
        const res = await window.storage.get(MONITORING_RATES_KEY, true);
        if (res && res.value) setMonitoringRates(JSON.parse(res.value));
      } catch (e) { /* nothing stored yet */ }
    })();
  }, [session]);

  // Load company logo (uploaded by a Manager, shown on every login type —
  // stays public/unauthenticated so it renders before anyone signs in)
  useEffect(() => {
    (async () => {
      try {
        const res = await window.storage.get(LOGO_KEY, true);
        if (res && res.value) setLogoUrl(res.value);
      } catch (e) { /* nothing stored yet */ }
    })();
  }, []);

  // Load company name (used in the header alongside the logo — also public)
  useEffect(() => {
    (async () => {
      try {
        const res = await window.storage.get(COMPANY_NAME_KEY, true);
        if (res && res.value) setCompanyName(res.value);
      } catch (e) { /* nothing stored yet — keep the default */ }
    })();
  }, []);

  const persistJobs = useCallback(async (updated, { throwOnError = false } = {}) => {
    // The default path is optimistic — instant UI feedback, with a failed
    // write just silently reconciled by the next poll, which is the right
    // tradeoff for routine actions where a retry costs nothing. The
    // patrolman's final job submission (see JobDetailPatrolman's submit())
    // is different: its local "submitted" status is also what tells that
    // screen it's safe to delete the offline draft holding the outcome
    // text and photos (jobDraft.js) — an optimistic flip here would erase
    // that safety net the instant a write silently failed, which is
    // exactly the data loss this was built to prevent. throwOnError skips
    // the optimistic update and only reflects — or throws — once the
    // write is actually confirmed.
    if (!throwOnError) {
      setJobs(updated);
      prevJobsRef.current = updated;
    }
    // Photos never belong in this blob — every signed-in device polls it,
    // and photos are stored separately (jobPhotos.js) for exactly that
    // reason. Stripped here too as a backstop in case a future call site
    // ever passes one through by accident.
    const slim = updated.map(({ photos, ...rest }) => rest);
    try {
      const result = await window.storage.set(JOBS_KEY, JSON.stringify(slim), true);
      // The server merges in any job this device's write didn't even
      // mention, on the assumption it was added concurrently by another
      // device since this one's last poll (see mergeJobsWrite in
      // api/kv.js) — adopt that result immediately so this tab doesn't
      // have to wait out a poll cycle to see a job it would otherwise
      // have no idea exists.
      const merged = JSON.parse(result.value);
      if (throwOnError) {
        const finalJobs = merged.length === slim.length ? updated : merged;
        setJobs(finalJobs);
        prevJobsRef.current = finalJobs;
      } else if (merged.length !== slim.length) {
        setJobs(merged);
        prevJobsRef.current = merged;
      }
    } catch (e) {
      console.error(e);
      if (throwOnError) throw e;
    }
  }, []);

  // Same op-based, read-fresh-then-write pattern as persistSites below —
  // this used to be a blind full-array overwrite, the same class of bug
  // fixed there.
  const persistZones = useCallback(async (op, payload) => {
    setZones((prev) => applyZonesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(ZONES_KEY, op, payload);
      setZones(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Every mutation is a named operation (add one, update one by id, delete
  // one by id, ...) applied server-side to whatever's currently stored,
  // read fresh immediately before writing back — never a client-computed
  // full array. Sites can be added by both Manager and Control Room (see
  // OPERATOR_UP_WRITE_KEYS in api/kv.js), so a full-array overwrite
  // computed from one device's possibly-stale local `sites` could
  // silently erase a site added elsewhere since its last load — this is
  // what actually happened in a real incident. See LIST_OP_KEYS/
  // applySitesOp in api/kv.js for the server side of this.
  const persistSites = useCallback(async (op, payload) => {
    setSites((prev) => applySitesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(SITES_KEY, op, payload);
      setSites(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based, read-fresh-then-write pattern as persistSites above.
  // Only ever called from RunSheetsManager, which only renders for the
  // one pilot login (see isDanLogin) — the server enforces the same
  // restriction independently (see api/kv.js), so this isn't the only
  // thing standing between everyone else and this key.
  const persistRunSheets = useCallback(async (op, payload) => {
    setRunSheets((prev) => applyRunSheetsOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(RUN_SHEETS_KEY, op, payload);
      setRunSheets(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistZoneAreas = useCallback(async (op, payload) => {
    setZoneAreas((prev) => applyZoneAreasOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(ZONE_AREAS_KEY, op, payload);
      setZoneAreas(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistRunStartPoints = useCallback(async (op, payload) => {
    setRunStartPoints((prev) => applyRunStartPointsOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(RUN_START_POINTS_KEY, op, payload);
      setRunStartPoints(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistPayRateTemplates = useCallback(async (op, payload) => {
    setPayRateTemplates((prev) => applyPayRateTemplatesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PAY_RATE_TEMPLATES_KEY, op, payload);
      setPayRateTemplates(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistPayRateRules = useCallback(async (op, payload) => {
    setPayRateRules((prev) => applyPayRateRulesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PAY_RATE_RULES_KEY, op, payload);
      setPayRateRules(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistPermanentPatrolSites = useCallback(async (op, payload) => {
    setPermanentPatrolSites((prev) => applyPermanentPatrolSitesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PERMANENT_PATROL_SITES_KEY, op, payload);
      setPermanentPatrolSites(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistIncidentTemplates = useCallback(async (op, payload) => {
    setIncidentTemplates((prev) => applyIncidentTemplatesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(INCIDENT_TEMPLATES_KEY, op, payload);
      setIncidentTemplates(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based pattern as persistRunSheets above.
  const persistPublishedWeeks = useCallback(async (op, payload) => {
    setPublishedWeeks((prev) => applyPublishedWeeksOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PUBLISHED_WEEKS_KEY, op, payload);
      setPublishedWeeks(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  const persistPayAdjustments = useCallback(async (op, payload) => {
    setPayAdjustments((prev) => applyPayAdjustmentsOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PAY_ADJUSTMENTS_KEY, op, payload);
      setPayAdjustments(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  const persistPayPeriodStatus = useCallback(async (op, payload) => {
    setPayPeriodStatus((prev) => applyPayPeriodStatusOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(PAY_PERIOD_STATUS_KEY, op, payload);
      setPayPeriodStatus(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based, read-fresh-then-write pattern as persistSites below —
  // this used to be a blind full-array overwrite, the same class of bug
  // fixed there. A patrolman's roster entry for today going missing (only
  // showing under "All patrolmen" instead of "Rostered today" on the
  // dispatch form) traced back to exactly this: the Excel roster import
  // in particular computed its whole merged array from whatever `roster`
  // the browser had loaded, so an import run from a stale tab could
  // silently drop an entry someone else had just added. `importRows`
  // returns `{ created, updated }` alongside the new value, computed
  // server-side against the fresh copy — surfaced here for the import UI.
  const persistRoster = useCallback(async (op, payload) => {
    setRoster((prev) => applyRosterOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(ROSTER_KEY, op, payload);
      setRoster(JSON.parse(res.value));
      return { ok: true, created: res.created, updated: res.updated };
    } catch (e) {
      console.error(e);
      return { ok: false };
    }
  }, []);

  // Same op-based, read-fresh-then-write pattern as persistSites above —
  // this used to be a blind full-array overwrite, and a Manager editing
  // Standard Phrases from more than one tab/session hit exactly the
  // stale-overwrite bug that motivated that fix: an add made in one tab
  // could be silently erased by an unrelated edit saved from another,
  // stale one. Returns true/false so callers can tell a genuine failure
  // apart from success, instead of always reporting success regardless.
  const persistOutcomePhrases = useCallback(async (op, payload) => {
    setOutcomePhrases((prev) => applyPhrasesOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(OUTCOME_PHRASES_KEY, op, payload);
      setOutcomePhrases(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  // Same op-based, read-fresh-then-write pattern as persistSites above
  // (see its comment, and applyNameListOp in api/kv.js) — these lists can
  // be open for editing in more than one Manager tab at once, so a
  // client-computed full-array replacement risked the same silent-erase
  // bug. Dedupe + sort still happens server-side (applyNameListOp).
  const persistMonitoringCompanies = useCallback(async (op, payload) => {
    setMonitoringCompanies((prev) => applyNameListOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(MONITORING_COMPANIES_KEY, op, payload);
      setMonitoringCompanies(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  const persistBureaus = useCallback(async (op, payload) => {
    setBureaus((prev) => applyNameListOpLocal(prev, op, payload));
    try {
      const res = await window.storage.applyOp(BUREAUS_KEY, op, payload);
      setBureaus(JSON.parse(res.value));
      return true;
    } catch (e) {
      console.error(e);
      return false;
    }
  }, []);

  const persistResponseRate = useCallback(async (updated) => {
    setResponseRate(updated);
    try { await window.storage.set(RESPONSE_RATE_KEY, JSON.stringify(updated), true); } catch (e) { console.error(e); }
  }, []);

  const persistBureauRates = useCallback(async (updated) => {
    setBureauRates(updated);
    try { await window.storage.set(BUREAU_RATES_KEY, JSON.stringify(updated), true); } catch (e) { console.error(e); }
  }, []);

  const persistMonitoringRates = useCallback(async (updated) => {
    setMonitoringRates(updated);
    try { await window.storage.set(MONITORING_RATES_KEY, JSON.stringify(updated), true); } catch (e) { console.error(e); }
  }, []);

  const persistPublicHolidays = useCallback(async (updated) => {
    const clean = updated.slice().sort((a, b) => a.date.localeCompare(b.date));
    setPublicHolidays(clean);
    setHolidayDates(clean.map((x) => x.date));
    try { await window.storage.set(PUBLIC_HOLIDAYS_KEY, JSON.stringify(clean), true); } catch (e) { console.error(e); }
  }, []);

  const persistLogo = useCallback(async (dataUrl) => {
    setLogoUrl(dataUrl);
    try { await window.storage.set(LOGO_KEY, dataUrl, true); } catch (e) { console.error(e); }
  }, []);

  const persistCompanyName = useCallback(async (name) => {
    setCompanyName(name);
    try { await window.storage.set(COMPANY_NAME_KEY, name, true); } catch (e) { console.error(e); }
  }, []);

  // Poll shared storage + fire notifications
  useEffect(() => {
    if (!session) return;
    const t = setInterval(async () => {
      try {
        const res = await window.storage.getIfChanged(JOBS_KEY, jobsUpdatedAtRef.current);
        if (!res || res.unchanged) return; // nothing new since last tick — nothing to do
        if (!res.value) return;
        jobsUpdatedAtRef.current = res.updatedAt || null;
        const fresh = JSON.parse(res.value);
        const prev = prevJobsRef.current;

        if (session.role === "patrolman") {
          // A job that just popped from "scheduled" to "dispatched" (see
          // promote-scheduled-jobs.js) is also "newly assigned" as far as
          // this device is concerned — it was deliberately kept out of
          // `mine` and this same check while still "scheduled", so this
          // is the first moment it should beep/bank a banner. A job still
          // "scheduled" is excluded outright — assigning it ahead of time
          // must stay silent until it actually pops.
          const newlyAssigned = fresh.filter((j) => {
            if (j.assigneeId !== session.id || j.status === "scheduled") return false;
            const wasPrev = prev.find((p) => p.id === j.id);
            return !wasPrev || wasPrev.status === "scheduled";
          });
          if (newlyAssigned.length) {
            beep([1046, 1046, 1046]);
            setBanner({ type: "job", text: `New job dispatched: ${newlyAssigned[0].jobNumber} — ${newlyAssigned[0].siteName}` });
          }

          const newlyCancelled = fresh.filter((j) => {
            if (j.assigneeId !== session.id || j.status !== "cancelled") return false;
            const wasPrev = prev.find((p) => p.id === j.id);
            // A scheduled job cancelled before it ever popped was never
            // shown to this patrolman in the first place (see `mine`
            // above) — no "stand down" notice is owed for a job they
            // never saw as theirs.
            return wasPrev && wasPrev.status !== "cancelled" && wasPrev.status !== "scheduled";
          });
          if (newlyCancelled.length) {
            beep([440, 330]);
            setBanner({ type: "cancel", text: `Job cancelled — stand down: ${newlyCancelled[0].jobNumber} — ${newlyCancelled[0].siteName}` });
          }
        }
        if (session.role === "operator") {
          const nowBreaching = fresh.filter((j) => {
            if (!isResponseJob(j)) return false;
            const wasOk = prev.find((p) => p.id === j.id);
            const t1 = jobTiming(j, Date.now());
            const t0 = wasOk ? jobTiming(wasOk, Date.now()) : null;
            return j.status === "dispatched" && t1.level === "breach" && (!t0 || t0.level !== "breach");
          });
          if (nowBreaching.length) {
            beep([440, 440]);
            setBanner({ type: "breach", text: `SLA exceeded on ${nowBreaching[0].jobNumber} — ${nowBreaching[0].siteName}. Log a delay reason.` });
          }

          const newlyAcknowledged = fresh.filter((j) => {
            if (!j.acknowledgedAt) return false;
            const wasPrev = prev.find((p) => p.id === j.id);
            return wasPrev && !wasPrev.acknowledgedAt;
          });
          if (newlyAcknowledged.length) {
            beep([880]);
            setBanner({ type: "ack", text: `${newlyAcknowledged[0].assigneeName} acknowledged ${newlyAcknowledged[0].jobNumber} — ${newlyAcknowledged[0].siteName}` });
          }
        }
        setJobs(fresh);
        prevJobsRef.current = fresh;
      } catch (e) { /* ignore poll errors */ }
      // Every signed-in device polls this on its own timer, all day (see
      // BOARD_POLL_MS's own comment for why it's 15s, not shorter) —
      // push already delivers a new dispatch/stand-down instantly, so
      // this poll only has to be fast enough for everything else (another
      // operator's edits, SLA state, closed jobs) to feel current, not
      // instant. getIfChanged (see storageShim.js) keeps the cost of each
      // tick down further: one where nothing's changed — most of them —
      // comes back as a few bytes instead of the whole board.
    }, BOARD_POLL_MS);
    return () => clearInterval(t);
  }, [session]);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 6000);
    return () => clearTimeout(t);
  }, [banner]);

  // Only Control Room roles can actually upload a roster, so there's
  // nothing for a patrolman to do with this — and recomputed on every
  // 15s clock tick (`now`) the same way everything else time-sensitive
  // in this component already is, so it appears/disappears on its own
  // without needing a refresh.
  const rosterGap = session && session.role !== "patrolman" && session.role !== "provider" ? nextWeekRosterGap(new Date(now), roster) : null;

  if (!session) {
    return (
      <ToastContext.Provider value={showToast}>
        <ConfirmContext.Provider value={showConfirm}>
          <Shell>
            {updateAvailable && <UpdateAvailableBanner />}
            <Login
              logoutReason={logoutReason}
              logoUrl={logoUrl}
              companyName={companyName}
              onLogin={(s) => { setSession(s); setLogoutReason(null); resyncJobAlertsIfEnabled(); }}
            />
            <ToastOverlay toast={toast} />
            <ConfirmDialog confirmState={confirmState} onClose={() => setConfirmState(null)} />
          </Shell>
        </ConfirmContext.Provider>
      </ToastContext.Provider>
    );
  }

  return (
    <ToastContext.Provider value={showToast}>
      <ConfirmContext.Provider value={showConfirm}>
        <Shell>
          <TopBar session={session} roster={roster} onSignOut={handleSignOut} onOpenSettings={() => setShowSettings(true)} now={now} logoUrl={logoUrl} companyName={companyName} />
          {updateAvailable && <UpdateAvailableBanner />}
          {rosterGap && <RosterUploadBanner mondayLabel={rosterGap.mondayLabel} sundayLabel={rosterGap.sundayLabel} overdue={rosterGap.overdue} />}
          {banner && <NotifBanner banner={banner} onDismiss={() => setBanner(null)} />}
          {showSettings && (
            <SettingsModal session={session} onClose={() => setShowSettings(false)} />
          )}
          {!accountsLoaded || !sitesLoaded ? (
            <div style={{ padding: 40, color: "var(--text-dim)" }}>Loading dispatch board…</div>
          ) : session.role === "manager" ? (
            <ManagerView session={session} accounts={accounts} setAccounts={setAccounts} zones={zones} persistZones={persistZones} sites={sites} persistSites={persistSites} runSheets={runSheets} persistRunSheets={persistRunSheets} zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas} permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites} runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints} payRateTemplates={payRateTemplates} persistPayRateTemplates={persistPayRateTemplates} payRateRules={payRateRules} persistPayRateRules={persistPayRateRules} incidentTemplates={incidentTemplates} persistIncidentTemplates={persistIncidentTemplates} publishedWeeks={publishedWeeks} persistPublishedWeeks={persistPublishedWeeks} payAdjustments={payAdjustments} persistPayAdjustments={persistPayAdjustments} payPeriodStatus={payPeriodStatus} persistPayPeriodStatus={persistPayPeriodStatus} roster={roster} persistRoster={persistRoster} outcomePhrases={outcomePhrases} persistOutcomePhrases={persistOutcomePhrases} monitoringCompanies={monitoringCompanies} persistMonitoringCompanies={persistMonitoringCompanies} bureaus={bureaus} persistBureaus={persistBureaus} responseRate={responseRate} persistResponseRate={persistResponseRate} bureauRates={bureauRates} persistBureauRates={persistBureauRates} monitoringRates={monitoringRates} persistMonitoringRates={persistMonitoringRates} publicHolidays={publicHolidays} persistPublicHolidays={persistPublicHolidays} logoUrl={logoUrl} persistLogo={persistLogo} companyName={companyName} persistCompanyName={persistCompanyName} jobs={jobs} persistJobs={persistJobs} now={now} />
          ) : session.role === "operator" ? (
            <OperatorView session={session} jobs={jobs} accounts={accounts} sites={sites} persistSites={persistSites} zones={zones} roster={roster} persistRoster={persistRoster} persist={persistJobs} now={now} companyName={companyName} logoUrl={logoUrl} monitoringCompanies={monitoringCompanies} bureaus={bureaus} />
          ) : session.role === "provider" ? (
            <ProviderView session={session} jobs={jobs} persist={persistJobs} now={now} roster={roster} companyName={companyName} logoUrl={logoUrl} />
          ) : (
            <PatrolmanView session={session} roster={roster} jobs={jobs} persist={persistJobs} outcomePhrases={outcomePhrases} now={now} companyName={companyName} logoUrl={logoUrl} />
          )}
          <ToastOverlay toast={toast} />
          <ConfirmDialog confirmState={confirmState} onClose={() => setConfirmState(null)} />
        </Shell>
      </ConfirmContext.Provider>
    </ToastContext.Provider>
  );
}

/* ---------------------------------------------------------------
   TOAST — a brief confirmation popup, centered in the window, for
   "saved / removed / created" style actions across the app.
---------------------------------------------------------------- */

const ToastContext = createContext(() => {});
function useToast() {
  return useContext(ToastContext);
}

function ToastOverlay({ toast }) {
  if (!toast) return null;
  const isError = toast.type === "error";
  return (
    <div style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, pointerEvents: "none" }}>
      <div
        style={{
          display: "flex", alignItems: "center", gap: 10, padding: "14px 24px", borderRadius: 10,
          background: isError ? "#FEF2F2" : "#FFFFFF",
          border: `1px solid ${isError ? "var(--breach)" : "var(--ok)"}`,
          boxShadow: "0 12px 32px rgba(0,0,0,0.22)",
          fontSize: 13.5, fontWeight: 600,
          color: isError ? "#B91C1C" : "var(--text)",
          maxWidth: 360, textAlign: "center",
        }}
      >
        {isError ? <AlertTriangle size={17} color="var(--breach)" /> : <CheckCircle2 size={17} color="var(--ok)" />}
        {toast.text}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------
   CONFIRM — an in-app "Delete this?" popup, centered in the window,
   replacing the browser's native window.confirm() dialog.
---------------------------------------------------------------- */

const ConfirmContext = createContext(() => {});
function useConfirm() {
  return useContext(ConfirmContext);
}

function ConfirmDialog({ confirmState, onClose }) {
  if (!confirmState) return null;
  const { message, onConfirm, confirmLabel = "Delete", danger = true } = confirmState;
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 360, maxWidth: "90vw", padding: 20, boxShadow: "0 12px 32px rgba(0,0,0,0.28)" }}>
        <div style={{ fontSize: 13.5, lineHeight: 1.5, marginBottom: 18 }}>{message}</div>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button onClick={onClose} style={secondaryBtn}>Cancel</button>
          <button
            onClick={() => { const cb = onConfirm; onClose(); cb(); }}
            style={{ ...primaryBtn, ...(danger ? { background: "var(--breach)" } : {}) }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------
   SHELL / THEME
---------------------------------------------------------------- */

// index.html caps #root at 880px wide, centered — fine for the app's own
// content (forms, boards, cards all have their own sensible maxWidth), but
// a full-bleed colored background (the navy header/sign-in backdrop) would
// otherwise show plain white gutters on anything wider than that. This is
// the standard "break out of a centered container" trick: 100vw plus a
// negative margin computed against the *viewport* width cancels out
// #root's own centering, independent of how wide #root actually is.
// boxSizing: border-box is required here — nothing in this app resets it
// globally, so without it the element's own padding would add on top of
// the 100vw width instead of being included in it, overflowing the
// viewport by the padding amount and introducing an unwanted horizontal
// scrollbar.
const fullBleedStyle = { width: "100vw", boxSizing: "border-box", marginLeft: "calc(50% - 50vw)", marginRight: "calc(50% - 50vw)" };

function Shell({ children }) {
  return (
    <div
      style={{
        "--bg": "#FFFFFF",
"--panel": "#FFFFFF",
"--panel-alt": "#F1F3F5",
"--border": "#D6DBE1",
"--text": "#000000",
"--text-dim": "#4B5563",
"--accent": "#FFB020",
"--accent-dim": "#FFF1D6",
"--navy": "#0B2545",
"--navy-dim": "#13335E",
"--ok": "#15803D",
"--warn": "#B45309",
"--breach": "#DC2626",
"--info": "#2563EB",
        "--mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        "--sans": "'Segoe UI', system-ui, -apple-system, sans-serif",
      background: "var(--bg)",
        color: "var(--text)",
        fontFamily: "var(--sans)",
        minHeight: "100vh",
      }}
    >
      {children}
    </div>
  );
}

function Logo({ src }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      {src ? (
        <img src={src} alt="Company logo" style={{ width: 48, height: 48, borderRadius: 6, objectFit: "contain" }} />
      ) : (
        <div style={{ width: 26, height: 26, borderRadius: 6, background: "var(--accent)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Radio size={15} color="#0B0E11" strokeWidth={2.5} />
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------
   LOGIN — role select, then Login Name / Password only
---------------------------------------------------------------- */

function Login({ logoutReason, logoUrl, companyName, onLogin }) {
  const [role, setRole] = useState(null);
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const loginNameRef = useRef(null);
  const passwordRef = useRef(null);

  async function submit() {
    setError("");
    const loginName = (loginNameRef.current?.value || "").trim();
    const password = passwordRef.current?.value || "";
    if (!loginName || !password) { setError("Enter a login name and password."); return; }
    setBusy(true);
    try {
      const account = await apiLogin(loginName, password, role);
      onLogin(account);
    } catch (err) {
      setError(err.message || "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  function handleKeyDown(e) {
    if (e.key === "Enter") submit();
  }

  if (!role) {
    return (
      <LoginCardShell maxWidth={400}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}><Logo src={logoUrl} /></div>
        <div style={{ fontSize: 16, fontWeight: 800, textAlign: "center", marginBottom: 4 }}>
          {companyName} Alarm Response Dispatch
        </div>
        <div style={{ fontSize: 13, color: "var(--text-dim)", textAlign: "center", marginBottom: 28 }}>
          Choose your sign-in
        </div>
        {logoutReason && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: 12, borderRadius: 7, background: "#FFFBEB", border: "1px solid var(--warn)", color: "#92400E", fontSize: 12.5, marginBottom: 20 }}>
            {logoutReason === "superseded" ? (
              <><ShieldAlert size={14} /> Signed out — this login was opened in another window or device.</>
            ) : logoutReason === "inactivity" ? (
              <><Clock size={14} /> Signed out after 30 minutes of inactivity — please sign in again.</>
            ) : logoutReason === "sessionLimit" ? (
              <><Clock size={14} /> Signed out after 12 hours — please sign in again to start a fresh shift.</>
            ) : (
              <><Clock size={14} /> Your session expired — please sign in again.</>
            )}
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button onClick={() => setRole("manager")} style={roleCardStyle}>
            <RoleIcon Icon={Users} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Manager</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Create and manage logins</div>
            </div>
            <ChevronRight size={16} color="var(--text-dim)" style={{ marginLeft: "auto" }} />
          </button>
          <button onClick={() => setRole("operator")} style={roleCardStyle}>
            <RoleIcon Icon={ShieldAlert} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Control Room</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Dispatch, review, and report</div>
            </div>
            <ChevronRight size={16} color="var(--text-dim)" style={{ marginLeft: "auto" }} />
          </button>
          <button onClick={() => setRole("patrolman")} style={roleCardStyle}>
            <RoleIcon Icon={Radio} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Patrolman</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>View and attend jobs on your run</div>
            </div>
            <ChevronRight size={16} color="var(--text-dim)" style={{ marginLeft: "auto" }} />
          </button>
          <button onClick={() => setRole("provider")} style={roleCardStyle}>
            <RoleIcon Icon={Truck} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Provider</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>View jobs dispatched to your company</div>
            </div>
            <ChevronRight size={16} color="var(--text-dim)" style={{ marginLeft: "auto" }} />
          </button>
        </div>
      </LoginCardShell>
    );
  }

  return (
    <LoginCardShell maxWidth={360}>
      <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}><Logo src={logoUrl} /></div>
      <div style={{ fontSize: 15, fontWeight: 800, textAlign: "center", marginBottom: 20 }}>
        {companyName} Alarm Response Dispatch
      </div>
      <button onClick={() => { setRole(null); setError(""); }} style={backBtn}>
        <ArrowLeft size={13} /> Change sign-in type
      </button>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 16, marginTop: 8 }}>
        {role === "operator" ? "Control Room sign-in" : role === "manager" ? "Manager sign-in" : role === "provider" ? "Provider sign-in" : "Patrolman sign-in"}
      </div>

      <div>
        <Field label="Login Name">
          <input
            ref={loginNameRef}
            autoFocus
            name="loginName"
            defaultValue=""
            onKeyDown={handleKeyDown}
            placeholder={role === "operator" ? "e.g. ControlRoom1" : role === "manager" ? "e.g. Manager1" : role === "provider" ? "e.g. Provider1" : "e.g. T13"}
            style={selectStyle}
          />
        </Field>
        <Field label="Password">
          <div style={{ position: "relative" }}>
            <input
              ref={passwordRef}
              name="password"
              type={showPw ? "text" : "password"}
              defaultValue=""
              onKeyDown={handleKeyDown}
              style={{ ...selectStyle, paddingRight: 34 }}
            />
            <button type="button" onClick={() => setShowPw((v) => !v)} style={{ position: "absolute", right: 6, top: 6, background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}>
              {showPw ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </Field>

        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 12 }}>{error}</div>}

        <button type="button" disabled={busy} onClick={submit} style={{ width: "100%", padding: "12px 0", borderRadius: 7, border: "none", background: "var(--navy)", color: "#fff", fontWeight: 700, cursor: "pointer", fontSize: 13.5, opacity: busy ? 0.6 : 1 }}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </div>

      <div style={{ marginTop: 16, padding: 12, borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)", fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
        Forgotten your password? Ask your Manager to reset it from Manage logins — they'll send you a new one.
      </div>
    </LoginCardShell>
  );
}

// Full-bleed navy backdrop behind the white sign-in card — same brand
// language as the signed-in app's header (see TopBar) so the very first
// screen anyone sees looks like part of the same app, not a plain white
// form bolted on the front of it. `logoUrl`/`companyName` aren't threaded
// through here since the logo itself already appears inside each card.
function LoginCardShell({ maxWidth, children }) {
  return (
    <div style={{ ...fullBleedStyle, minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, background: "linear-gradient(135deg, var(--navy) 0%, var(--navy-dim) 100%)" }}>
      <div style={{ width: "100%", maxWidth, background: "var(--panel)", borderRadius: 14, padding: "36px 32px", boxShadow: "0 20px 50px rgba(0,0,0,0.25)" }}>
        {children}
      </div>
    </div>
  );
}

// Light-amber icon tile for each role option — same accent-dim color the
// rest of the app already uses for an active/selected state, so these
// read as "accented" rather than introducing a new tint just for this.
function RoleIcon({ Icon }) {
  return (
    <div style={{ width: 36, height: 36, borderRadius: 8, background: "#E8EDF5", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      <Icon size={18} color="var(--navy)" />
    </div>
  );
}

const roleCardStyle = {
  display: "flex", alignItems: "center", gap: 12, padding: "14px 14px", borderRadius: 10,
  border: "1px solid var(--border)", background: "var(--panel)", cursor: "pointer", textAlign: "left",
  color: "var(--text)", font: "inherit",
};

/* ---------------------------------------------------------------
   TOP BAR / NOTIF BANNER / SETTINGS
---------------------------------------------------------------- */

function TopBar({ session, roster, onSignOut, onOpenSettings, now, logoUrl, companyName }) {
  // The session's own "run" is a snapshot of the account's default run
  // taken at login — if today's roster puts this patrolman on a
  // different run, show that instead so it matches what's on their jobs.
  const todaysRun = roster?.find((r) => r.date === rosterDateISO() && r.patrolmanLoginName === session.loginName)?.run || session.run;
  return (
    <div style={{ ...fullBleedStyle, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", rowGap: 10, padding: "12px 20px", background: "linear-gradient(135deg, var(--navy) 0%, var(--navy-dim) 100%)", color: "#fff" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <Logo src={logoUrl} />
        <div style={{ fontSize: 13.5, fontWeight: 700 }}>{companyName} Alarm Response Dispatch</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", justifyContent: "flex-end" }}>
        <div style={{ fontFamily: "var(--mono)", fontSize: 12.5, color: "#B9C4D6" }}>
          {new Date(now).toLocaleTimeString("en-AU", { hour12: false })}
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>{session.displayName} <span style={{ color: "#B9C4D6", fontWeight: 400 }}>({session.loginName})</span></div>
          <div style={{ fontSize: 10.5, color: "#B9C4D6", textTransform: "uppercase", letterSpacing: 0.5 }}>
            {session.role === "operator" ? "Control Room" : session.role === "manager" ? "Manager" : session.role === "provider" ? "Provider" : `Patrolman · ${todaysRun}`}
          </div>
        </div>
        <button onClick={onOpenSettings} title="Change password" style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: 7, cursor: "pointer", color: "#fff" }}>
          <Settings size={14} />
        </button>
        <button onClick={onSignOut} title="Sign out" style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: "7px 10px", cursor: "pointer", color: "#fff", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
          <LogOut size={14} /> Sign out
        </button>
      </div>
    </div>
  );
}

// Horizontal replacement for the old left sidebar — used by both
// OperatorView and ManagerView, each passing their own tab list, so the
// two keep their separate tab sets but share one visual style (active tab
// underlined in the accent color, same as the rest of the app's accent
// usage) instead of each hand-rolling its own sidebar.
function TopNav({ tabs, activeTab, onSelect }) {
  return (
    <div style={{ ...fullBleedStyle, display: "flex", gap: 24, flexWrap: "wrap", padding: "0 20px", background: "var(--navy)" }}>
      {tabs.map((t) => (
        <button
          key={t.id}
          onClick={() => onSelect(t.id)}
          style={{
            display: "flex", alignItems: "center", gap: 7, padding: "12px 2px", marginBottom: -1,
            background: "none", border: "none", borderBottom: `2.5px solid ${activeTab === t.id ? "var(--accent)" : "transparent"}`,
            cursor: "pointer", fontSize: 12.5, fontWeight: 600,
            color: activeTab === t.id ? "#fff" : "#9FB0CB",
          }}
        >
          <t.icon size={14} /> {t.label}
        </button>
      ))}
    </div>
  );
}

function NotifBanner({ banner, onDismiss }) {
  const style = banner.type === "breach"
    ? { background: "#FEF2F2", border: "var(--breach)", color: "#B91C1C", Icon: AlertTriangle }
    : banner.type === "cancel"
    ? { background: "#FFFBEB", border: "var(--warn)", color: "#92400E", Icon: Ban }
    : { background: "#F0FDF4", border: "var(--ok)", color: "#166534", Icon: Bell };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 20px", background: style.background, borderBottom: `1px solid ${style.border}`, color: style.color, fontSize: 12.5 }}>
      <style.Icon size={15} />
      <span style={{ flex: 1 }}>{banner.text}</span>
      <button onClick={onDismiss} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}><X size={14} /></button>
    </div>
  );
}

// Deliberately no dismiss button — unlike NotifBanner this doesn't
// auto-clear either, since the point is to keep asking until the tab
// actually reloads onto the new build.
function UpdateAvailableBanner() {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 20px", background: "#EFF6FF", borderBottom: "1px solid var(--info)", color: "#1D4ED8", fontSize: 12.5 }}>
      <RefreshCw size={15} />
      <span style={{ flex: 1 }}>A new version of this app is available.</span>
      <button onClick={() => window.location.reload()} style={{ background: "var(--info)", border: "none", borderRadius: 6, padding: "6px 12px", color: "#fff", cursor: "pointer", fontSize: 12, fontWeight: 600 }}>
        Refresh now
      </button>
    </div>
  );
}

// Shown to Control Room (manager/operator — whoever can actually upload
// a roster) once nextWeekRosterGap's Friday-1pm deadline has passed with
// nothing on the roster yet for next week. Self-resolving: the moment
// any entry for that week is added, roster updates and this stops being
// rendered on the next tick — no dismiss button, nothing to remember to
// clear.
function RosterUploadBanner({ mondayLabel, sundayLabel, overdue }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 20px", background: overdue ? "#FEF2F2" : "#FFFBEB", borderBottom: `1px solid ${overdue ? "var(--breach)" : "var(--warn)"}`, color: overdue ? "#B91C1C" : "#92400E", fontSize: 12.5 }}>
      <CalendarDays size={15} />
      <span style={{ flex: 1 }}>
        {overdue
          ? `This week's roster (${mondayLabel} – ${sundayLabel}) still hasn't been uploaded — add it now.`
          : `Next week's roster (${mondayLabel} – ${sundayLabel}) hasn't been uploaded yet.`}
      </span>
    </div>
  );
}

function SettingsModal({ session, onClose }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const showToast = useToast();

  async function submit() {
    setError("");
    if (!current) { setError("Current password is required."); return; }
    if (next.length < 4) { setError("New password must be at least 4 characters."); return; }
    if (next !== confirm) { setError("New passwords don't match."); return; }
    setBusy(true);
    try {
      await apiChangeOwnPassword(current, next);
      onClose();
      showToast("Password updated.");
    } catch (err) {
      setError(err.message || "Couldn't update password.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 340, padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <SectionTitle icon={Lock} title="Change password" small />
          <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>
        <div>
          <Field label="Current password"><input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} style={selectStyle} /></Field>
          <Field label="New password"><input type="password" value={next} onChange={(e) => setNext(e.target.value)} style={selectStyle} /></Field>
          <Field label="Confirm new password"><input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} style={selectStyle} /></Field>
          {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
          <button type="button" disabled={busy} onClick={submit} style={{ ...primaryBtn, width: "100%", justifyContent: "center", opacity: busy ? 0.6 : 1 }}>{busy ? "Updating…" : "Update password"}</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------
   STATUS BADGES
---------------------------------------------------------------- */

function StatusBadge({ status }) {
  const m = STATUS_META[status];
  return (
    <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: m.color, border: `1px solid ${m.color}55`, background: `${m.color}18`, padding: "3px 8px", borderRadius: 20 }}>
      {m.label}
    </span>
  );
}

function SlaChip({ job, now }) {
  if (job.status !== "dispatched") return null;
  const t = jobTiming(job, now);
  const color = t.level === "breach" ? "var(--breach)" : t.level === "warn" ? "var(--warn)" : "var(--ok)";
  const label = t.remaining >= 0 ? `${t.remaining}m left` : `${Math.abs(t.remaining)}m over`;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700, color, border: `1px solid ${color}66`, padding: "3px 8px", borderRadius: 20 }}>
      <Clock size={11} /> {label}
    </span>
  );
}

// Separate from SlaChip on purpose — this counts down to what the
// patrolman actually said, not the site's SLA, so Control Room can watch
// both side by side and see immediately if one is running out while the
// other still has runway.
function EtaChip({ job, now }) {
  if (job.status !== "dispatched" || job.onsiteTime) return null;
  const remaining = etaCountdown(job, now);
  if (remaining === null) return null;
  const color = remaining < 0 ? "var(--breach)" : remaining <= 10 ? "var(--warn)" : "var(--info)";
  const label = remaining >= 0 ? `ETA ${remaining}m left` : `ETA ${Math.abs(remaining)}m over`;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700, color, border: `1px solid ${color}66`, padding: "3px 8px", borderRadius: 20 }}>
      <Navigation size={11} /> {label}
    </span>
  );
}

// A small colored label distinguishing a non-Response job at a glance on
// the board and in job detail views — omitted entirely for Response jobs
// (still the large majority), so their cards look exactly as they always
// have.
function JobTypeBadge({ jobType }) {
  if (!jobType || jobType === "response") return null;
  return (
    <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: "var(--navy)", border: "1px solid var(--navy)55", background: "#E8EDF5", padding: "3px 8px", borderRadius: 20, display: "inline-flex", alignItems: "center", gap: 4 }}>
      <KeyRound size={11} /> {jobTypeLabel(jobType)}
    </span>
  );
}

// Key pickup/drop-off has no SLA — this just shows the deadline the
// operator picked at dispatch, in plain "informational" styling rather
// than the urgent red/amber SlaChip uses, since there's no restricted
// timeframe to enforce.
function DueByChip({ job, now }) {
  if (job.status === "cancelled" || !job.dueBy) return null;
  const remaining = keyJobRemaining(job, now);
  const label = remaining >= 0 ? `Due ${fmtTime(job.dueBy)} — ${remaining}m left` : `Due ${fmtTime(job.dueBy)} — ${Math.abs(remaining)}m over`;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700, color: "var(--info)", border: "1px solid var(--info)66", padding: "3px 8px", borderRadius: 20 }}>
      <Clock size={11} /> {label}
    </span>
  );
}

// Random patrol has no SLA either — just a running "N of M done" count,
// visible to both the patrolman logging them and control room watching
// the board.
function PatrolProgressChip({ job }) {
  const { completed, required } = patrolProgress(job);
  if (!required) return null;
  const done = completed >= required;
  const color = done ? "var(--ok)" : "var(--info)";
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700, color, border: `1px solid ${color}66`, padding: "3px 8px", borderRadius: 20 }}>
      <RotateCcw size={11} /> {completed}/{required} patrols
    </span>
  );
}

// Control Room's view of every patrol pass logged against a Random Patrol
// job — each one now holds its own onsite/offsite time, outcome, docket
// and photos (see JobDetailPatrolman's submit()), so this replaces what
// used to be a single shared onsite/offsite/outcome/photos block that
// only ever actually reflected the very last pass. Photos are fetched on
// demand per pass (not all N eagerly) since most of the time nobody opens
// more than one or two to check.
function RandomPatrolHistory({ job, onSavePatrol }) {
  const [openIndex, setOpenIndex] = useState(null);
  const [photosByIndex, setPhotosByIndex] = useState({});
  const patrols = job.patrolLogs || [];

  async function toggle(p) {
    if (openIndex === p.index) { setOpenIndex(null); return; }
    setOpenIndex(p.index);
    if (p.photoCount > 0 && !photosByIndex[p.index]) {
      const photos = await fetchJobPhotos(`${job.id}:p${p.index}`);
      setPhotosByIndex((prev) => ({ ...prev, [p.index]: photos }));
    }
  }

  if (patrols.length === 0) return <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No patrols logged yet.</div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {[...patrols].reverse().map((p) => (
        <RandomPatrolRow
          key={p.index} job={job} patrol={p}
          open={openIndex === p.index} onToggle={() => toggle(p)}
          photos={photosByIndex[p.index]} onSave={onSavePatrol}
        />
      ))}
    </div>
  );
}

// One patrol pass, expandable to show its own onsite/offsite/outcome/
// docket/photos, with an inline "Edit" for Control Room to correct an
// already-submitted pass — e.g. a docket typo, or a finding that needs
// amending — without needing to wait for (or reopen) the whole job.
// Doesn't re-send that pass's backup email on a correction, same as
// editing a normal job's outcome after it's already been through
// EmailModal: the correction is saved and logged, not re-emailed.
function RandomPatrolRow({ job, patrol: p, open, onToggle, photos, onSave }) {
  const done = !!p.offsiteTime;
  const [editing, setEditing] = useState(false);
  const [outcomeEdit, setOutcomeEdit] = useState(p.outcomeNotes || "");
  const [docketEdit, setDocketEdit] = useState(p.docketNo || "");
  const [onsiteEdit, setOnsiteEdit] = useState(toLocalInputValue(p.onsiteTime));
  const [offsiteEdit, setOffsiteEdit] = useState(p.offsiteTime ? toLocalInputValue(p.offsiteTime) : "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setOutcomeEdit(p.outcomeNotes || "");
    setDocketEdit(p.docketNo || "");
    setOnsiteEdit(toLocalInputValue(p.onsiteTime));
    setOffsiteEdit(p.offsiteTime ? toLocalInputValue(p.offsiteTime) : "");
    setEditing(false);
    // eslint-disable-next-line
  }, [p.outcomeNotes, p.docketNo, p.onsiteTime, p.offsiteTime]);

  async function save() {
    setBusy(true);
    try {
      await onSave({
        ...p,
        outcomeNotes: outcomeEdit.trim(),
        docketNo: docketEdit.trim(),
        onsiteTime: fromLocalInputValue(onsiteEdit),
        offsiteTime: offsiteEdit ? fromLocalInputValue(offsiteEdit) : p.offsiteTime,
      });
      setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
      <button
        onClick={onToggle}
        style={{ width: "100%", textAlign: "left", padding: "10px 12px", background: "none", border: "none", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}
      >
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Patrol {p.index} of {job.patrolsRequired || 0}</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
            Onsite {fmtDateTime(p.onsiteTime)}{done ? ` — Offsite ${fmtDateTime(p.offsiteTime)}` : " — in progress"}
          </div>
        </div>
        <span style={{ fontSize: 10.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.4, color: done ? "var(--ok)" : "var(--warn)" }}>{done ? "Submitted" : "Onsite"}</span>
      </button>
      {open && (
        <div style={{ padding: "0 12px 12px" }}>
          {!editing ? (
            <>
              {p.docketNo && <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 4 }}>Docket: {p.docketNo}</div>}
              {p.outcomeNotes && <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap", marginBottom: 8 }}>{p.outcomeNotes}</div>}
              {!done && <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>Not yet submitted by the patrolman.</div>}
              {p.photoCount > 0 && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                  {!photos ? (
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>Loading photos…</div>
                  ) : (
                    photos.map((ph, i) => (
                      <img
                        key={i} src={ph.dataUrl} alt="patrol evidence"
                        onClick={() => openDataUrlImage(ph.dataUrl)}
                        title="Click to open full size in a new tab"
                        style={{ width: 84, height: 84, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", cursor: "pointer" }}
                      />
                    ))
                  )}
                </div>
              )}
              {done && onSave && (
                <button onClick={() => setEditing(true)} style={{ ...secondaryBtn, padding: "4px 10px", fontSize: 11.5 }}>Edit this patrol</button>
              )}
            </>
          ) : (
            <>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
                <Field label="Onsite time" style={{ marginBottom: 0 }}>
                  <input type="datetime-local" value={onsiteEdit} onChange={(e) => setOnsiteEdit(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
                </Field>
                <Field label="Offsite time" style={{ marginBottom: 0 }}>
                  <input type="datetime-local" value={offsiteEdit} onChange={(e) => setOffsiteEdit(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
                </Field>
              </div>
              <UpperTextarea rows={3} value={outcomeEdit} onChange={setOutcomeEdit} style={{ ...selectStyle, resize: "vertical", marginBottom: 8 }} />
              <Field label="Docket number">
                <input value={docketEdit} onChange={(e) => setDocketEdit(e.target.value)} style={selectStyle} />
              </Field>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setEditing(false)} style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11.5 }}>Cancel</button>
                <button onClick={save} disabled={busy} style={{ ...primaryBtn, padding: "5px 10px", fontSize: 11.5 }}>{busy ? "Saving…" : "Save correction"}</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Picks the right urgency/progress indicator for a job's type — the one
// piece every SlaChip call site used to render unconditionally now goes
// through this instead, so Response jobs keep their SLA chip untouched
// and the other three types get their own equivalent.
function JobUrgencyChip({ job, now }) {
  // Nothing here means anything yet for a job that hasn't popped — no SLA
  // clock, due-by countdown, or patrol progress applies before it's
  // actually dispatched.
  if (job.status === "scheduled") return null;
  if (isResponseJob(job)) return <SlaChip job={job} now={now} />;
  if (job.jobType === "keyPickup" || job.jobType === "keyDropoff") return <DueByChip job={job} now={now} />;
  if (job.jobType === "randomPatrol") return <PatrolProgressChip job={job} />;
  return null;
}

// Six-step lifecycle used by JobProgressBar. Returns null for cancelled
// and scheduled jobs (neither has a meaningful "next milestone" to show
// progress toward — see JobProgressBar for what each shows instead).
function jobMilestones(job) {
  if (job.status === "cancelled" || job.status === "scheduled") return null;
  const submitted = job.status !== "dispatched";
  const resultDone = job.status === "reviewed" || job.status === "emailed";
  const resultLabel = job.status === "emailed" ? "Sent" : job.status === "reviewed" ? "Closed" : "Result";
  const etaText = job.eta ? (job.eta.label === "Other" ? job.eta.detail : job.eta.label) : null;
  return [
    { key: "dispatched", label: "Dispatched", done: true, ts: job.dispatchTime },
    { key: "acknowledged", label: "Acknowledged", done: !!job.acknowledgedAt, ts: job.acknowledgedAt, sub: etaText ? `ETA ${etaText}` : null },
    { key: "onsite", label: "Onsite", done: !!job.onsiteTime, ts: job.onsiteTime },
    { key: "submitted", label: "Submitted", done: submitted, ts: job.offsiteTime },
    { key: "offsite", label: "Offsite", done: !!job.offsiteTime, ts: job.offsiteTime },
    { key: "result", label: resultLabel, done: resultDone, ts: job.status === "emailed" ? job.emailedAt : null },
  ];
}

function JobProgressBar({ job, compact }) {
  const milestones = jobMilestones(job);
  if (!milestones) {
    if (job.status === "scheduled") {
      return compact ? null : (
        <div style={{ fontSize: 11.5, color: "#0EA5E9", fontWeight: 600 }}>
          Scheduled for {fmtDateTime(job.scheduledFor)}{job.attendanceTime ? ` — attendance due ${fmtTime(job.attendanceTime)}` : ""}
        </div>
      );
    }
    return compact ? null : (
      <div style={{ fontSize: 11.5, color: "var(--breach)", fontWeight: 600 }}>Cancelled</div>
    );
  }
  const dotSize = compact ? 7 : 20;
  return (
    <div style={{ display: "flex", alignItems: "center" }}>
      {milestones.map((m, i) => (
        <React.Fragment key={m.key}>
          {i > 0 && <div style={{ width: compact ? 8 : 18, height: 2, background: m.done ? "var(--ok)" : "var(--border)", flexShrink: 0 }} />}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }} title={`${m.label}${m.ts ? ` — ${fmtDateTime(m.ts)}` : ""}${m.sub ? ` (${m.sub})` : ""}`}>
            <div style={{
              width: dotSize, height: dotSize, borderRadius: "50%", flexShrink: 0,
              background: m.done ? "var(--ok)" : "var(--panel)",
              border: `1px solid ${m.done ? "var(--ok)" : "var(--border)"}`,
              display: "flex", alignItems: "center", justifyContent: "center",
            }}>
              {!compact && m.done && <CheckCircle2 size={13} color="#fff" />}
            </div>
            {!compact && <div style={{ fontSize: 9.5, color: m.done ? "var(--text)" : "var(--text-dim)", marginTop: 4, whiteSpace: "nowrap" }}>{m.label}</div>}
            {!compact && m.sub && <div style={{ fontSize: 8.5, color: "var(--accent)", fontWeight: 600, whiteSpace: "nowrap" }}>{m.sub}</div>}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------
   OPERATOR VIEW
---------------------------------------------------------------- */

function dashboardGreeting(now) {
  const hour = new Date(now).getHours();
  return hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

// Landing tab for Control Room — a one-glance summary (today's volume,
// what's breaching or unacknowledged right now, what's scheduled next)
// so getting a read on the shift doesn't require opening the Dispatch
// board and scanning every row first. Everything here is derived from
// the same `jobs`/`roster` data the rest of OperatorView already has —
// no separate fetch of its own.
function OperatorDashboard({ session, jobs, roster, now, onOpenJob, onNavigate }) {
  const nowDate = new Date(now);
  const todayISO = dateOnlyISO(nowDate);
  const firstName = (session.displayName || "").split(" ")[0] || session.displayName;

  const activeJobs = jobs.filter((j) => BOARD_ACTIVE_KEYS.has(j.status));
  const awaitingAck = jobs.filter((j) => j.status === "dispatched" && !j.acknowledgedAt);

  const dispatchedToday = jobs.filter((j) => j.dispatchTime && dateOnlyISO(new Date(j.dispatchTime)) === todayISO && j.status !== "scheduled");
  const closedToday = dispatchedToday.filter((j) => j.status === "emailed");

  const respondedToday = dispatchedToday.filter((j) => isResponseJob(j) && j.onsiteTime);
  const avgResponseMin = respondedToday.length
    ? Math.round(respondedToday.reduce((sum, j) => sum + (new Date(j.onsiteTime) - new Date(j.dispatchTime)) / 60000, 0) / respondedToday.length)
    : null;

  const rosterUploaded = thisWeekRosterUploaded(nowDate, roster || []);

  // Breaching Response jobs first (most urgent), then anything still
  // unacknowledged — capped so a very bad morning doesn't turn this into
  // another full board to scroll through; the Dispatch board itself is
  // still there for that.
  const needsAttention = jobs
    .filter((j) => j.status === "dispatched" && ((isResponseJob(j) && jobTiming(j, now).level === "breach") || !j.acknowledgedAt))
    .sort((a, b) => {
      const aBreach = isResponseJob(a) && jobTiming(a, now).level === "breach";
      const bBreach = isResponseJob(b) && jobTiming(b, now).level === "breach";
      if (aBreach !== bBreach) return aBreach ? -1 : 1;
      return new Date(a.dispatchTime) - new Date(b.dispatchTime);
    })
    .slice(0, 6);

  const scheduledToday = jobs
    .filter((j) => j.status === "scheduled" && j.scheduledFor && dateOnlyISO(new Date(j.scheduledFor)) === todayISO)
    .sort((a, b) => new Date(a.scheduledFor) - new Date(b.scheduledFor));

  const pendingEmails = jobs.filter((j) => j.status === "reviewed");

  return (
    <div>
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", flexWrap: "wrap", gap: 14, marginBottom: 20 }}>
        <div>
          <div style={{ fontSize: 20, fontWeight: 800 }}>{dashboardGreeting(now)}, {firstName}</div>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 3 }}>
            {nowDate.toLocaleDateString("en-AU", { day: "2-digit", month: "short", year: "numeric" })}
          </div>
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={() => onNavigate("new")} style={primaryBtn}><Send size={13} /> New job</button>
          <button onClick={() => onNavigate("scheduled")} style={secondaryBtn}>Scheduled jobs</button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 14, marginBottom: 18 }}>
        <div style={{ borderRadius: 10, padding: "16px 18px", background: "linear-gradient(135deg, var(--navy) 0%, var(--navy-dim) 100%)", color: "#fff" }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, opacity: 0.85 }}>Active jobs right now</div>
          <div style={{ fontSize: 24, fontWeight: 800, marginTop: 6 }}>{activeJobs.length}</div>
          <div style={{ fontSize: 11, opacity: 0.75, marginTop: 4 }}>{awaitingAck.length} awaiting acknowledgement</div>
        </div>
        <div style={{ borderRadius: 10, padding: "16px 18px", border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-dim)" }}>Dispatched today</div>
          <div style={{ fontSize: 24, fontWeight: 800, marginTop: 6 }}>{dispatchedToday.length}</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 4 }}>{closedToday.length} closed out</div>
        </div>
        <div style={{ borderRadius: 10, padding: "16px 18px", border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-dim)" }}>Avg response time</div>
          <div style={{ fontSize: 24, fontWeight: 800, marginTop: 6 }}>{avgResponseMin !== null ? `${avgResponseMin}m` : "—"}</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 4 }}>{respondedToday.length} response job{respondedToday.length !== 1 ? "s" : ""} today</div>
        </div>
        <div style={{ borderRadius: 10, padding: "16px 18px", border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-dim)" }}>This week's roster</div>
          <div style={{ marginTop: 8 }}>
            <span style={{ display: "inline-block", padding: "3px 10px", borderRadius: 12, fontSize: 10.5, fontWeight: 700, background: rosterUploaded ? "#DCFCE7" : "#FEF3C7", color: rosterUploaded ? "#166534" : "#92400E" }}>
              {rosterUploaded ? "Uploaded" : "Not uploaded"}
            </span>
          </div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 6 }}><a href="#" onClick={(e) => { e.preventDefault(); onNavigate("roster"); }} style={{ color: "var(--info)", textDecoration: "none", fontWeight: 600 }}>Open roster →</a></div>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1.6fr 1fr", gap: 16, alignItems: "start" }}>
        <div style={{ borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "16px 18px" }}>
          <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 10 }}>Needs attention</div>
          {needsAttention.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>Nothing pending — every active job is on track.</div>
          ) : (
            <>
              {needsAttention.map((j) => {
                const breach = isResponseJob(j) && jobTiming(j, now).level === "breach";
                return (
                  <div key={j.id} style={{ padding: "10px 0", borderBottom: "1px solid #F0F2F5" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5 }}>
                      <span>
                        <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", marginRight: 7, background: breach ? "var(--breach)" : "var(--warn)" }} />
                        <b>Job #{j.jobNumber}</b> — {j.siteName}
                      </span>
                      <a href="#" onClick={(e) => { e.preventDefault(); onOpenJob(j.id); }} style={{ color: "var(--info)", textDecoration: "none", fontWeight: 600, fontSize: 12.5 }}>Open →</a>
                    </div>
                    <div style={{ display: "flex", gap: 7, marginTop: 7, flexWrap: "wrap", alignItems: "center" }}>
                      <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text-dim)", border: "1px solid var(--border)", padding: "3px 8px", borderRadius: 20 }}>Dispatched {fmtTime(j.dispatchTime)}</span>
                      <JobUrgencyChip job={j} now={now} />
                      <EtaChip job={j} now={now} />
                      {!j.acknowledgedAt && <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-dim)" }}>Not yet acknowledged</span>}
                    </div>
                  </div>
                );
              })}
              <div style={{ marginTop: 10, fontSize: 11.5, color: "var(--text-dim)" }}>{needsAttention.length} item{needsAttention.length !== 1 ? "s" : ""} need a look — everything else is on track.</div>
            </>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "14px 16px" }}>
            <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>Scheduled today</div>
            {scheduledToday.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Nothing scheduled for the rest of today.</div>
            ) : scheduledToday.map((j) => (
              <div key={j.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "6px 0", borderBottom: "1px solid #F0F2F5" }}>
                <span>{jobTypeLabel(j.jobType)} — {j.siteName}</span>
                <b>{fmtTime(j.scheduledFor)}</b>
              </div>
            ))}
          </div>
          <div style={{ borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "14px 16px" }}>
            <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>Pending client emails</div>
            {pendingEmails.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>None — all reviewed jobs have been sent.</div>
            ) : pendingEmails.slice(0, 5).map((j) => (
              <div key={j.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "6px 0", borderBottom: "1px solid #F0F2F5" }}>
                <span>Job #{j.jobNumber} — {j.siteName}</span>
                <a href="#" onClick={(e) => { e.preventDefault(); onOpenJob(j.id); }} style={{ color: "var(--info)", textDecoration: "none", fontWeight: 600 }}>Open →</a>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function OperatorView({ session, jobs, accounts, sites, persistSites, zones, roster, persistRoster, persist, now, companyName, logoUrl, monitoringCompanies, bureaus }) {
  const [tab, setTab] = useState("dashboard");
  const [selectedId, setSelectedId] = useState(null);
  // Jobs closed/cancelled 48h+ ago live off the board (see jobArchive.js).
  // Board fetches archived matches itself as the user searches (never all
  // of them at once — see jobArchive.js) and hands the full object back
  // here alongside its id, since it won't be in `jobs` for the lookup below.
  const [selectedArchivedJob, setSelectedArchivedJob] = useState(null);
  const selected = jobs.find((j) => j.id === selectedId) || (selectedArchivedJob?.id === selectedId ? selectedArchivedJob : null);
  function selectJob(id, archivedJob) {
    setSelectedId(id);
    setSelectedArchivedJob(archivedJob || null);
  }
  const patrolmen = accounts.filter((a) => a.role === "patrolman");
  const providers = accounts.filter((a) => a.role === "provider");

  function goTab(id) {
    setTab(id);
    selectJob(null);
  }

  return (
    <div>
      <TopNav
        activeTab={tab}
        onSelect={goTab}
        tabs={[
          { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
          { id: "board", label: "Dispatch board", icon: ShieldAlert },
          { id: "new", label: "New job", icon: Send },
          { id: "scheduled", label: "Scheduled jobs", icon: Clock },
          { id: "cancelled", label: "Cancelled jobs", icon: Ban },
          { id: "closed", label: "Closed jobs", icon: CheckCircle2 },
          { id: "roster", label: "Roster", icon: CalendarDays },
        ]}
      />
      <NoticeTicker />

      <div style={{ padding: 20, maxWidth: 1180, margin: "0 auto" }}>
        {tab === "dashboard" && <OperatorDashboard session={session} jobs={jobs} roster={roster} now={now} onOpenJob={(id) => { setTab("board"); selectJob(id); }} onNavigate={goTab} />}
        {tab === "board" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} roster={roster} />}
        {tab === "scheduled" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="scheduled" roster={roster} persist={persist} session={session} />}
        {tab === "cancelled" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="cancelled" roster={roster} />}
        {tab === "closed" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="emailed" roster={roster} />}
        {(tab === "board" || tab === "scheduled" || tab === "cancelled" || tab === "closed") && selected && (
          <JobDetailOperator job={selected} jobs={jobs} patrolmen={patrolmen} providers={providers} roster={roster} persist={persist} now={now} session={session} companyName={companyName} logoUrl={logoUrl} onBack={() => selectJob(null)} />
        )}
        {tab === "new" && <NewJobForm jobs={jobs} sites={sites} persistSites={persistSites} zones={zones} patrolmen={patrolmen} providers={providers} roster={roster} session={session} persist={persist} monitoringCompanies={monitoringCompanies} bureaus={bureaus} onCreated={(id) => { setTab("board"); selectJob(id); }} />}
        {tab === "roster" && <RosterView zones={zones} accounts={accounts} roster={roster} persistRoster={persistRoster} />}
      </div>
    </div>
  );
}

const BOARD_GROUPS = [
  { key: "scheduled", title: "Scheduled — not yet dispatched" },
  { key: "dispatched", title: "Out with patrolmen" },
  { key: "submitted", title: "Awaiting your review" },
  { key: "needsAction", title: "Sent back — waiting on patrolman" },
  { key: "reviewed", title: "Reviewed — ready to send" },
  { key: "emailed", title: "Closed out" },
  { key: "cancelled", title: "Cancelled / stood down" },
];
// "scheduled" deliberately left out of BOARD_ACTIVE_KEYS — a scheduled job
// hasn't dispatched yet, so it stays off the main Dispatch board's default
// view (and off the patrolman's dashboard — see PatrolmanView) until it
// pops; it gets its own "Scheduled jobs" tab instead (lockedStatus prop
// below), the same pattern as the dedicated Cancelled/Closed tabs.
const BOARD_ACTIVE_KEYS = new Set(["dispatched", "submitted", "needsAction", "reviewed"]);
const BOARD_STATUS_OPTIONS = [
  { value: "active", label: "Active jobs" },
  { value: "scheduled", label: "Scheduled" },
  { value: "cancelled", label: "Cancelled / stood down" },
  { value: "emailed", label: "Closed out" },
  { value: "all", label: "All statuses" },
];

// lockedStatus pins the board to one status with no picker — used by the
// dedicated "Cancelled jobs" / "Closed jobs" tabs. Left unset on the main
// Dispatch board, which defaults to active jobs only and lets Control
// Room widen the view (or search for anything by number/site/date).
function Board({ jobs, now, onSelect, lockedStatus, roster, persist, session }) {
  const [search, setSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [timeFrom, setTimeFrom] = useState("");
  const [timeTo, setTimeTo] = useState("");
  const [statusFilter, setStatusFilter] = useState(lockedStatus || "active");
  const [archiveMatches, setArchiveMatches] = useState([]);
  // Bulk-cancel is only offered on the dedicated Scheduled board — these
  // jobs haven't dispatched yet, so cancelling several at once is exactly
  // as safe as cancelling one (see ScheduledJobView's own confirmCancel,
  // which this mirrors). Bulk-cancelling already-active/dispatched jobs is
  // a materially bigger action (a patrolman may already be en route or
  // onsite) and deserves its own explicit decision, not a side effect of
  // this change.
  const canBulkCancel = lockedStatus === "scheduled" && persist && session;
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [showBulkCancelForm, setShowBulkCancelForm] = useState(false);
  const [bulkCancelReason, setBulkCancelReason] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [showBulkRename, setShowBulkRename] = useState(false);
  const showToast = useToast();

  function toggleSelectMode() {
    setSelectMode((v) => !v);
    setSelectedIds(new Set());
    setShowBulkCancelForm(false);
    setBulkCancelReason("");
  }
  function toggleSelected(id) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  // throwOnError — same reasoning as doDispatch's own fix: without it, a
  // failed save here would still flip these jobs to "cancelled" on screen
  // (persist's default optimistic path) even though nothing was actually
  // saved, only to silently revert on the next poll with no explanation —
  // the mirror image of a job that looks dispatched and then vanishes.
  async function confirmBulkCancel() {
    if (bulkBusy || selectedIds.size === 0) return;
    setBulkBusy(true);
    const reason = bulkCancelReason.trim() || "Cancelled before its scheduled dispatch time";
    const nowIso = new Date().toISOString();
    const updated = jobs.map((j) => {
      if (!selectedIds.has(j.id)) return j;
      return {
        ...j,
        status: "cancelled",
        cancelReason: reason,
        cancelledAt: nowIso,
        cancelledByLoginName: session.loginName,
        cancelledByName: session.displayName,
        activityLog: [...(j.activityLog || []), logEntry(session, "Cancelled", reason)],
      };
    });
    const count = selectedIds.size;
    try {
      await persist(updated, { throwOnError: true });
    } catch (e) {
      setBulkBusy(false);
      showToast("Couldn't cancel — check your connection and try again. Nothing was changed.", "error");
      return;
    }
    setBulkBusy(false);
    showToast(`${count} scheduled job${count === 1 ? "" : "s"} cancelled.`);
    setSelectMode(false);
    setSelectedIds(new Set());
    setShowBulkCancelForm(false);
    setBulkCancelReason("");
  }

  const groups = statusFilter === "all"
    ? BOARD_GROUPS
    : statusFilter === "active"
    ? BOARD_GROUPS.filter((g) => BOARD_ACTIVE_KEYS.has(g.key))
    : BOARD_GROUPS.filter((g) => g.key === statusFilter);
  const groupKeys = new Set(groups.map((g) => g.key));

  const q = search.trim().toLowerCase();
  const hasFilter = q || dateFrom || dateTo || timeFrom || timeTo || (!lockedStatus && statusFilter !== "active");
  // Same continuous-window combination as the Reports tab's date/time
  // filter — (dateFrom at timeFrom) through (dateTo at timeTo) as one
  // span, not a time-of-day band re-checked independently on every day
  // in the range.
  const startBound = dateFrom ? new Date(`${dateFrom}T${timeFrom || "00:00"}:00`) : null;
  const endBound = dateTo ? new Date(`${dateTo}T${timeTo || "23:59"}:59.999`) : null;
  const filtered = jobs.filter((j) => {
    if (q && !j.jobNumber.toLowerCase().includes(q) && !j.siteName.toLowerCase().includes(q)) return false;
    const dt = new Date(j.dispatchTime);
    if (startBound && dt < startBound) return false;
    if (endBound && dt > endBound) return false;
    return true;
  });
  const visible = filtered.filter((j) => groupKeys.has(j.status));

  // A typed search also reaches jobs the daily archive sweep has already
  // moved off this board (closed/cancelled 48h+ ago) — queried server-side
  // (see jobArchive.js) so this stays fast and bounded no matter how much
  // history has piled up; debounced so it doesn't fire on every keystroke.
  useEffect(() => {
    if (!q) { setArchiveMatches([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      searchArchivedJobs(q).then((results) => { if (!cancelled) setArchiveMatches(results); });
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
  }, [q]);

  function clearFilters() {
    setSearch(""); setDateFrom(""); setDateTo(""); setTimeFrom(""); setTimeTo("");
    if (!lockedStatus) setStatusFilter("active");
  }

  if (jobs.length === 0 && !q) return <Empty text="No jobs dispatched yet. Use “New job” to send the first alarm response." />;

  return (
    <div>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap", marginBottom: 20, padding: 12, borderRadius: 8, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
        <Field label="Job number or site" style={{ marginBottom: 0, flex: "1 1 200px" }}>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. JB-0002 or Northgate" style={{ ...selectStyle, background: "var(--panel)" }} />
        </Field>
        {!lockedStatus && (
          <Field label="Status" style={{ marginBottom: 0 }}>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 180 }}>
              {BOARD_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
        )}
        <Field label="Date from" style={{ marginBottom: 0 }}>
          <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 160 }} />
        </Field>
        <Field label="From time" style={{ marginBottom: 0 }}>
          <Time24Input value={timeFrom} onChange={(e) => setTimeFrom(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 120 }} />
        </Field>
        <Field label="Date to" style={{ marginBottom: 0 }}>
          <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 160 }} />
        </Field>
        <Field label="To time" style={{ marginBottom: 0 }}>
          <Time24Input value={timeTo} onChange={(e) => setTimeTo(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 120 }} />
        </Field>
        {hasFilter && <button onClick={clearFilters} style={{ ...secondaryBtn, marginBottom: 0 }}><X size={13} /> Clear filters</button>}
        {lockedStatus === "scheduled" && persist && (
          <button onClick={() => setShowBulkRename(true)} style={{ ...secondaryBtn, marginBottom: 0 }}><Pencil size={13} /> Bulk edit job number</button>
        )}
      </div>

      {canBulkCancel && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
          <button onClick={toggleSelectMode} style={secondaryBtn}>
            {selectMode ? <X size={13} /> : <CheckCircle2 size={13} />} {selectMode ? "Cancel selecting" : "Select jobs to cancel"}
          </button>
          {selectMode && (
            <>
              <span style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{selectedIds.size} selected</span>
              <button
                onClick={() => setShowBulkCancelForm(true)}
                disabled={selectedIds.size === 0}
                style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)66", opacity: selectedIds.size === 0 ? 0.5 : 1, cursor: selectedIds.size === 0 ? "not-allowed" : "pointer" }}
              >
                <Ban size={13} /> Cancel selected
              </button>
            </>
          )}
        </div>
      )}

      {showBulkCancelForm && (
        <div style={{ marginBottom: 14, padding: 14, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
            <Ban size={14} /> Cancel {selectedIds.size} scheduled job{selectedIds.size === 1 ? "" : "s"} — none of them go out to the patrolman
          </div>
          <UpperTextarea rows={2} value={bulkCancelReason} onChange={setBulkCancelReason} placeholder="e.g. No longer required — client cancelled the booking" style={{ ...selectStyle, resize: "vertical" }} />
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 6 }}>This comment is saved on every selected job.</div>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button onClick={confirmBulkCancel} disabled={bulkBusy} style={{ ...primaryBtn, background: "var(--breach)", opacity: bulkBusy ? 0.6 : 1, cursor: bulkBusy ? "not-allowed" : "pointer" }}>
              <Ban size={14} /> {bulkBusy ? "Cancelling…" : "Confirm cancel"}
            </button>
            <button onClick={() => setShowBulkCancelForm(false)} disabled={bulkBusy} style={secondaryBtn}>Never mind</button>
          </div>
        </div>
      )}

      {showBulkRename && (
        <BulkRenameJobNumberModal jobs={jobs} persist={persist} session={session} onClose={() => setShowBulkRename(false)} />
      )}

      {visible.length === 0 && archiveMatches.length === 0 && (
        <Empty text={
          hasFilter ? "No jobs match these filters."
          : lockedStatus ? "Nothing here yet."
          : "No active jobs right now — check Cancelled jobs or Closed jobs for past activity."
        } />
      )}

      {groups.map((g) => {
        const meta = STATUS_META[g.key];
        // Every other group is newest-first (most recent alarm/closure on
        // top) — but a scheduled job's dispatchTime is a future pop-up
        // time, not something that already happened, so newest-first
        // would bury the soonest-due one at the bottom of the list right
        // when Control Room most needs to find and review it before it
        // pops. Soonest-first instead, for this group only.
        const list = filtered.filter((j) => j.status === g.key).sort((a, b) =>
          g.key === "scheduled" ? new Date(a.dispatchTime) - new Date(b.dispatchTime) : new Date(b.dispatchTime) - new Date(a.dispatchTime)
        );
        if (!list.length) return null;
        return (
          <div key={g.key} style={{ marginBottom: 22 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.6, color: meta.color, marginBottom: 8 }}>
              <span style={{ width: 8, height: 8, borderRadius: "50%", background: meta.color }} />
              {g.title} ({list.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {list.map((j) => (
                <div key={j.id} style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                  {selectMode && (
                    <input
                      type="checkbox"
                      checked={selectedIds.has(j.id)}
                      onChange={() => toggleSelected(j.id)}
                      style={{ marginTop: 17, flexShrink: 0, width: 15, height: 15, cursor: "pointer" }}
                    />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <JobCard job={j} now={now} onClick={() => (selectMode ? toggleSelected(j.id) : onSelect(j.id))} roster={roster} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        );
      })}

      {archiveMatches.length > 0 && (
        <div style={{ marginBottom: 22 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>
            <Archive size={13} />
            Archived — closed 48h+ ago ({archiveMatches.length})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, opacity: 0.75 }}>
            {archiveMatches.sort((a, b) => new Date(b.dispatchTime) - new Date(a.dispatchTime)).map((j) => <JobCard key={j.id} job={j} now={now} onClick={() => onSelect(j.id, j)} roster={roster} />)}
          </div>
        </div>
      )}
    </div>
  );
}

// Fixes a mistake made once but typed into every occurrence of a
// multi-date "Add another date" schedule (e.g. the same wrong client
// reference number copied down all 38 rows) — scoped to scheduled jobs
// only, matched by their current (exact, case-insensitive) job number,
// so it can't accidentally touch a live/closed job that just happens to
// share a number. Each renamed job gets its own activity-log entry.
function BulkRenameJobNumberModal({ jobs, persist, session, onClose }) {
  const [oldNumber, setOldNumber] = useState("");
  const [newNumber, setNewNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const showToast = useToast();

  const matches = oldNumber.trim()
    ? jobs.filter((j) => j.status === "scheduled" && j.jobNumber.trim().toUpperCase() === oldNumber.trim().toUpperCase())
    : [];
  const canApply = oldNumber.trim() && newNumber.trim() && oldNumber.trim().toUpperCase() !== newNumber.trim().toUpperCase() && matches.length > 0;

  async function apply() {
    if (!canApply) return;
    setBusy(true);
    setError("");
    try {
      const matchIds = new Set(matches.map((j) => j.id));
      const updated = jobs.map((j) => (matchIds.has(j.id) ? {
        ...j,
        jobNumber: newNumber.trim(),
        activityLog: [...(j.activityLog || []), logEntry(session, "Job number corrected", `${j.jobNumber} → ${newNumber.trim()} (bulk edit)`)],
      } : j));
      await persist(updated, { throwOnError: true });
      showToast(`Updated ${matches.length} scheduled job${matches.length === 1 ? "" : "s"} to ${newNumber.trim()}.`);
      onClose();
    } catch (e) {
      setError(e.message || "Couldn't update — try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 420, maxWidth: "90%", padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <SectionTitle icon={Pencil} title="Bulk edit job number" small />
          <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 14 }}>
          Changes the job number on every scheduled job that currently has it — handy after a typo got copied across a whole month of dates. Only jobs still in Scheduled jobs are touched; anything already dispatched or closed is left alone.
        </div>
        <Field label="Current job number (on the scheduled jobs to fix)">
          <input value={oldNumber} onChange={(e) => setOldNumber(e.target.value)} placeholder="e.g. 433347" style={selectStyle} autoFocus />
        </Field>
        <Field label="Correct job number">
          <input value={newNumber} onChange={(e) => setNewNumber(e.target.value)} placeholder="e.g. 433345" style={selectStyle} />
        </Field>
        <div style={{ fontSize: 12, color: oldNumber.trim() && matches.length === 0 ? "var(--warn)" : "var(--text-dim)", marginBottom: 14 }}>
          {oldNumber.trim() ? `${matches.length} scheduled job${matches.length === 1 ? "" : "s"} currently ${matches.length === 1 ? "has" : "have"} "${oldNumber.trim()}".` : "Type the wrong number above to see how many scheduled jobs match."}
        </div>
        {error && <div style={{ color: "var(--breach)", fontSize: 12.5, marginBottom: 12 }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onClose} style={secondaryBtn}>Cancel</button>
          <button
            onClick={apply}
            disabled={!canApply || busy}
            style={{ ...primaryBtn, flex: 1, justifyContent: "center", opacity: canApply && !busy ? 1 : 0.5, cursor: canApply && !busy ? "pointer" : "not-allowed" }}
          >
            {busy ? "Updating…" : `Update ${matches.length || ""} job${matches.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function JobCard({ job, now, onClick, roster, hideMonitoring }) {
  const t = jobTiming(job, now);
  const borderColor = job.status === "dispatched" && isResponseJob(job) ? (t.level === "breach" ? "var(--breach)" : t.level === "warn" ? "var(--warn)" : "var(--border)") : "var(--border)";
  // Resolved against the roster (by this job's own dispatch date and
  // assignee) rather than trusting job.run/assigneeName as snapshotted at
  // dispatch time — see resolveJobRoster's own comment in reportUtils.js
  // for why that snapshot can go stale.
  const { run, patrolmanName } = resolveJobRoster(job, roster);
  return (
    <div onClick={onClick} style={{ padding: "12px 14px", borderRadius: 8, background: "var(--panel)", border: `1px solid ${borderColor}`, cursor: "pointer" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--text-dim)", width: 96, flexShrink: 0 }}>
          <div>{job.jobNumber}</div>
          <div style={{ fontSize: 10, marginTop: 2 }}>{fmtDateTime(job.dispatchTime)}</div>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{job.siteName}</div>
        </div>
        <JobTypeBadge jobType={job.jobType} />
        <StatusBadge status={job.status} />
        <ChevronRight size={15} color="var(--text-dim)" style={{ flexShrink: 0 }} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
        <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>{run}{hideMonitoring ? "" : ` · ${job.monitoringCo}`} · assigned {patrolmanName}{job.handlingName ? ` · handled by ${job.handlingName}` : ""}</span>
        {job.delayReason && <span title={job.delayReason}><AlertTriangle size={14} color="var(--warn)" /></span>}
        {job.status === "dispatched" && !job.onsiteTime && (
          job.acknowledgedAt
            ? (
              <span
                title={`Acknowledged by ${patrolmanName} at ${fmtTime(job.acknowledgedAt)}`}
                style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--ok)", fontSize: 11.5, fontWeight: 600 }}
              >
                <CheckCircle2 size={14} />
                {job.eta ? `ETA ${job.eta.label === "Other" ? job.eta.detail : job.eta.label}` : "Acknowledged"}
              </span>
            )
            : <span title="Not yet acknowledged by the patrolman" style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--warn)", fontSize: 11.5, fontWeight: 600 }}><Bell size={14} /> Not acknowledged</span>
        )}
        <EtaChip job={job} now={now} />
        <JobUrgencyChip job={job} now={now} />
      </div>
      <div style={{ marginTop: 8 }}>
        <JobProgressBar job={job} compact />
      </div>
    </div>
  );
}

function Empty({ text }) {
  return <div style={{ padding: 40, textAlign: "center", color: "var(--text-dim)", fontSize: 13, border: "1px dashed var(--border)", borderRadius: 10 }}>{text}</div>;
}

// Natural, run-then-name ordering for the "Dispatch to" list — a plain
// string sort would put "T15" before "T2" (comparing character by
// character), so localeCompare's numeric mode is used instead to sort
// runs the way a human would expect (T1, T2, ..., T15, T22, ...). When
// every entry shares the same run (a single-run group), this just
// degenerates to sorting by name.
function compareByRunThenName(a, b) {
  const runCmp = (a.run || "").localeCompare(b.run || "", undefined, { numeric: true, sensitivity: "base" });
  if (runCmp !== 0) return runCmp;
  return (a.displayName || "").localeCompare(b.displayName || "", undefined, { sensitivity: "base" });
}

/* ---------------------- New job form ---------------------- */

function NewJobForm({ jobs, sites, persistSites, zones, patrolmen, providers, roster, session, persist, monitoringCompanies, bureaus, onCreated }) {
  const showToast = useToast();
  // Response is the default the moment this screen opens, and dispatching
  // never resets it back — an operator sending several Key pickups (or
  // patrols) in a row stays on that tab between dispatches.
  const [jobType, setJobType] = useState("response");
  const [siteId, setSiteId] = useState("");
  const [siteQuery, setSiteQuery] = useState("");
  const [jobNumber, setJobNumber] = useState(() => `JB-${String(jobs.length + 1).padStart(4, "0")}`);
  const [orderNo, setOrderNo] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [keyInfo, setKeyInfo] = useState("");
  const [alarmCode, setAlarmCode] = useState("");
  const [dueByTime, setDueByTime] = useState("");
  const [patrolsRequired, setPatrolsRequired] = useState(1);
  const [patrolDurationHours, setPatrolDurationHours] = useState(1);
  const [addingSite, setAddingSite] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  // Schedule this job for later instead of dispatching it now — Control
  // Room still picks the site/patrolman/etc. up front, but the job stays
  // out of the live board and off the patrolman's dashboard (and sends no
  // push) until `scheduledForInput` arrives; see ScheduledJobView and
  // promote-scheduled-jobs.js for the rest of the lifecycle.
  const [isScheduled, setIsScheduled] = useState(false);
  const [scheduledForInput, setScheduledForInput] = useState("");
  const [attendanceTimeInput, setAttendanceTimeInput] = useState("");
  // Extra occurrences for the same job repeated on other dates — "Add
  // another date" below. Each gets its own pop-up/attendance time (seeded
  // from the previous occurrence, so only the date usually needs
  // changing) and its own job number, since a client's monitoring/bureau
  // reference is often different per visit even though everything else
  // about the job is identical.
  const [extraOccurrences, setExtraOccurrences] = useState([]);

  const site = sites.find((s) => s.id === siteId);

  const todaysEntries = roster.filter((r) => r.date === rosterDateISO());
  function rosteredPatrolmenFor(run) {
    const seen = new Set();
    return todaysEntries
      .filter((r) => r.run === run)
      .map((r) => patrolmen.find((p) => p.loginName === r.patrolmanLoginName))
      .filter((p) => p && !seen.has(p.loginName) && seen.add(p.loginName));
  }

  const rosteredOnThisRun = (site ? rosteredPatrolmenFor(site.run) : []).sort(compareByRunThenName);
  const fallbackOnThisRun = (site && rosteredOnThisRun.length === 0 ? patrolmen.filter((p) => p.run === site.run) : []).sort(compareByRunThenName);
  const rosteredElsewhereToday = (() => {
    const seen = new Set(rosteredOnThisRun.map((p) => p.loginName));
    return todaysEntries
      .filter((r) => !site || r.run !== site.run)
      .map((r) => {
        const p = patrolmen.find((p) => p.loginName === r.patrolmanLoginName);
        return p ? { ...p, run: r.run } : null;
      })
      .filter((p) => p && !seen.has(p.loginName) && seen.add(p.loginName))
      .sort(compareByRunThenName);
  })();
  // Sorted copy for the "All patrolmen" fallback group — the raw
  // `patrolmen` array (whatever order accounts came back from the
  // server) stays untouched since assigneeCandidates below only ever
  // looks a specific loginName up in it, never relies on its order.
  const patrolmenByRun = [...patrolmen].sort(compareByRunThenName);

  const recommended = rosteredOnThisRun.length ? rosteredOnThisRun : fallbackOnThisRun;
  // Same order as the "Dispatch to" dropdown below — roster-corrected
  // entries (today's actual run) take priority over the raw account, so
  // dispatch() resolves the same run the dropdown actually showed. Providers
  // come last — they're only ever picked explicitly (never recommended),
  // since they're not on anyone's roster or run.
  const assigneeCandidates = [...rosteredOnThisRun, ...fallbackOnThisRun, ...rosteredElsewhereToday, ...patrolmen, ...providers];

  const siteLabel = (s) => `${s.name} — ${s.address}`;

  useEffect(() => {
    if (site) {
      setKeyInfo(site.keyInfo || "");
      setAlarmCode(site.alarmCode || "");
      // Only auto-fill when exactly one patrolman is on this run — e.g. a
      // run covered by separate day/night logins (see "T77"/"T77 Day" in
      // defaultAccounts.js) has more than one equally-plausible candidate,
      // and silently picking recommended[0] there risks defaulting to the
      // wrong shift. Leaving it blank forces an explicit pick instead.
      setAssigneeId(recommended.length === 1 ? recommended[0].loginName : "");
    }
    // eslint-disable-next-line
  }, [siteId]);

  function handleSiteQueryChange(value) {
    setSiteQuery(value);
    const match = sites.find((s) => siteLabel(s) === value);
    setSiteId(match ? match.id : "");
    if (match) setAddingSite(false);
  }

  function handleSiteAdded(newSite) {
    persistSites("add", { site: newSite });
    setSiteId(newSite.id);
    setSiteQuery(siteLabel(newSite));
    setAddingSite(false);
  }

  // Picked "Use existing site" off the duplicate-name prompt in
  // AddSiteInline — just selects it, exactly as if it had been found via
  // the site search above, instead of creating a near-duplicate record.
  function handleUseExistingSite(existingSite) {
    setSiteId(existingSite.id);
    setSiteQuery(siteLabel(existingSite));
    setAddingSite(false);
  }

  function clearSite() {
    setSiteId("");
    setSiteQuery("");
    setKeyInfo("");
    setAlarmCode("");
    setAssigneeId("");
    setAddingSite(false);
  }

  const typeReady =
    jobType === "randomPatrol" ? patrolsRequired > 0 && patrolDurationHours > 0
    : jobType === "keyPickup" || jobType === "keyDropoff" ? !!dueByTime
    : true;
  // Scheduling only makes sense for planned work (Random Patrol, Key
  // pickup/drop-off) — a Response is by definition an alarm reacted to as
  // it happens, never something booked ahead of time.
  const canSchedule = jobType !== "response";
  // Switching to Response drops any in-progress schedule rather than
  // silently carrying it over — the checkbox and its fields aren't even
  // shown for that type (see the "Schedule this for later" block below),
  // so a stale isScheduled=true from a previous tab must not survive.
  useEffect(() => {
    if (!canSchedule) { setIsScheduled(false); setScheduledForInput(""); setAttendanceTimeInput(""); setExtraOccurrences([]); }
    // eslint-disable-next-line
  }, [canSchedule]);
  const scheduledForIso = isScheduled && canSchedule ? fromLocalInputValue(scheduledForInput) : null;
  const attendanceTimeIso = isScheduled && canSchedule ? fromLocalInputValue(attendanceTimeInput) : null;
  const isActuallyScheduled = isScheduled && canSchedule;

  function addOccurrence() {
    const last = extraOccurrences.length ? extraOccurrences[extraOccurrences.length - 1] : { jobNumber, scheduledForInput, attendanceTimeInput };
    const suggestedNumber = `JB-${String(jobs.length + 2 + extraOccurrences.length).padStart(4, "0")}`;
    setExtraOccurrences((prev) => [...prev, {
      id: `occ_${Date.now()}_${prev.length}`,
      jobNumber: suggestedNumber,
      scheduledForInput: last.scheduledForInput,
      attendanceTimeInput: last.attendanceTimeInput,
    }]);
  }
  function removeOccurrence(id) {
    setExtraOccurrences((prev) => prev.filter((o) => o.id !== id));
  }
  function updateOccurrence(id, patch) {
    setExtraOccurrences((prev) => prev.map((o) => (o.id === id ? { ...o, ...patch } : o)));
  }

  const extraParsed = extraOccurrences.map((o) => ({
    ...o,
    scheduledForIso: fromLocalInputValue(o.scheduledForInput),
    attendanceTimeIso: fromLocalInputValue(o.attendanceTimeInput),
  }));
  const extraOccurrencesValid = extraParsed.every((o) => o.jobNumber.trim() && o.scheduledForIso && o.attendanceTimeIso);
  // Flagged, not blocked — a monitoring company's own reference number is
  // sometimes deliberately the same across a recurring patrol's visits,
  // so reusing one here is a real, intended case, not just a copy-paste
  // slip. The warning below still catches the slip; it just doesn't
  // assume that's always what happened.
  const allJobNumbersInBatch = [jobNumber.trim(), ...extraParsed.map((o) => o.jobNumber.trim())];
  const hasDuplicateJobNumbers = new Set(allJobNumbersInBatch.map((n) => n.toUpperCase())).size !== allJobNumbersInBatch.length;
  const canDispatch = site && description.trim() && assigneeId && jobNumber.trim() && typeReady
    && (!isActuallyScheduled || (scheduledForIso && attendanceTimeIso))
    && (!isActuallyScheduled || extraOccurrencesValid);

  // Guards against a double-click (or a slow network making someone tap
  // "Dispatch" again, thinking the first tap didn't register) creating
  // two separate job records for the same alarm — canDispatch alone only
  // checks the form is filled in, not whether a dispatch is already in
  // flight, and the form fields it's built from don't clear until this
  // whole function (including the await) finishes.
  async function dispatch() {
    if (dispatching) return;
    setDispatching(true);
    try {
      await doDispatch();
    } finally {
      setDispatching(false);
    }
  }

  // Shared by the primary occurrence and every extra date added below —
  // everything about the job (site, description, assignee, type-specific
  // fields) is identical across a batch; only the job number and the
  // scheduled/attendance times actually differ per occurrence. `idSuffix`
  // keeps ids unique even when several of these build in the same
  // Date.now() millisecond.
  function buildJobRecord({ jobNumberStr, scheduled, scheduledForIsoFor, attendanceTimeIsoFor, idSuffix }) {
    const assignee = assigneeCandidates.find((r) => r.loginName === assigneeId);
    const nowIso = new Date().toISOString();
    // A scheduled job's "dispatch time" (used everywhere else for sorting/
    // filtering/SLA-reference purposes) is the moment it's due to pop, not
    // the moment Control Room filled in this form — promote-scheduled-jobs.js
    // overwrites this with the real pop time once it actually fires.
    const referenceTimeIso = scheduledForIsoFor || nowIso;
    return {
      id: `job_${Date.now()}_${idSuffix}`,
      jobNumber: jobNumberStr.trim(),
      orderNo: orderNo.trim(),
      siteId: site.id,
      siteName: site.name,
      address: site.address,
      run: assignee.run || site.run,
      monitoringCo: site.monitoringCo,
      monitoringEmail: site.monitoringEmail || "",
      bureau: site.bureau || "",
      poNumber: site.poNumber || "",
      description: description.trim(),
      keyInfo,
      alarmCode,
      jobType,
      ...(jobType === "keyPickup" || jobType === "keyDropoff"
        ? { dueBy: computeDueBy(dueByTime, new Date(referenceTimeIso)) }
        : {}),
      ...(jobType === "randomPatrol"
        ? {
            patrolsRequired,
            patrolDurationHours,
            patrolWindowEnd: new Date(new Date(referenceTimeIso).getTime() + patrolDurationHours * 3600000).toISOString(),
            patrolLogs: [],
          }
        : {}),
      assigneeId: assignee.loginName,
      assigneeName: assignee.displayName,
      assigneeRole: assignee.role,
      dispatchedByLoginName: session.loginName,
      dispatchedByName: session.displayName,
      handlingLoginName: session.loginName,
      handlingName: session.displayName,
      dispatchTime: referenceTimeIso,
      status: scheduled ? "scheduled" : "dispatched",
      ...(scheduled ? { scheduledFor: scheduledForIsoFor, attendanceTime: attendanceTimeIsoFor } : {}),
      outcomeNotes: "",
      docketNo: "",
      photos: [],
      onsiteTime: null,
      offsiteTime: null,
      delayReason: null,
      reviewNotes: "",
      emailedAt: null,
      clientEmail: "",
      emailSentByApp: false,
      onsiteLocation: null,
      onsiteLocationName: null,
      offsiteLocation: null,
      offsiteLocationName: null,
      activityLog: [logEntry(
        session,
        scheduled ? "Scheduled" : "Dispatched",
        scheduled
          ? `Scheduled for ${fmtDateTime(scheduledForIsoFor)} — attendance due ${fmtTime(attendanceTimeIsoFor)} — assigned to ${assignee.displayName}`
          : jobType === "response" ? `Assigned to ${assignee.displayName}` : `${jobTypeLabel(jobType)} — assigned to ${assignee.displayName}`
      )],
      standDowns: [],
    };
  }

  async function doDispatch() {
    const primaryJob = buildJobRecord({
      jobNumberStr: jobNumber,
      scheduled: isActuallyScheduled,
      scheduledForIsoFor: scheduledForIso,
      attendanceTimeIsoFor: attendanceTimeIso,
      idSuffix: 0,
    });
    // Extra dates only ever exist alongside a scheduled primary — the
    // "Add another date" UI is itself nested inside the scheduling block
    // (see below) — so every one of these is also `scheduled: true`.
    const extraJobs = isActuallyScheduled
      ? extraParsed.map((o, i) => buildJobRecord({
          jobNumberStr: o.jobNumber,
          scheduled: true,
          scheduledForIsoFor: o.scheduledForIso,
          attendanceTimeIsoFor: o.attendanceTimeIso,
          idSuffix: i + 1,
        }))
      : [];
    const newJobs = [primaryJob, ...extraJobs];
    // throwOnError: a dispatch is the single most consequential write in
    // this app — without this, persist()'s default optimistic path shows
    // the job as sent (success toast, form cleared, onCreated navigates
    // away) the instant it's called, even if the actual save to the server
    // silently failed. The very next poll (every ~15s, on every signed-in
    // device, including this one) then overwrites local state with the
    // server's real ops:jobs — which never had the job — and it vanishes
    // from the board with no error ever shown. That's exactly how a job
    // can look dispatched to the operator who sent it and then disappear
    // minutes later with nothing in the activity log to explain why.
    try {
      await persist([...jobs, ...newJobs], { throwOnError: true });
    } catch (e) {
      showToast(`Couldn't ${isActuallyScheduled ? "schedule" : "dispatch"} — check your connection and try again. Nothing was sent.`, "error");
      return;
    }
    if (isActuallyScheduled) {
      showToast(
        newJobs.length > 1
          ? `${newJobs.length} jobs scheduled for ${primaryJob.assigneeName} — see the Scheduled jobs tab.`
          : `Job scheduled — it'll pop up for Control Room and ${primaryJob.assigneeName} at ${fmtDateTime(scheduledForIso)}.`
      );
    } else {
      notifyJobDispatch({
        jobId: primaryJob.id,
        loginName: primaryJob.assigneeId,
        role: primaryJob.assigneeRole || "patrolman",
        title: `New job — ${primaryJob.jobNumber}`,
        body: `${primaryJob.siteName} — tap Acknowledge to confirm receipt.`,
      }).then((result) => {
        if (!result.ok) {
          showToast(`Job dispatched, but push notifications are down: ${result.error || "unknown error"}`, "error");
        } else if (result.total === 0) {
          showToast(`Job dispatched, but that ${primaryJob.assigneeRole === "provider" ? "provider" : "patrolman"} hasn't turned on job alerts.`, "error");
        } else if (result.sent === 0) {
          showToast("Job dispatched, but the push alert failed to deliver.", "error");
        }
      });
    }
    setSiteId(""); setSiteQuery(""); setDescription(""); setAssigneeId(""); setKeyInfo(""); setAlarmCode(""); setOrderNo("");
    setDueByTime(""); setPatrolsRequired(1); setPatrolDurationHours(1);
    setIsScheduled(false); setScheduledForInput(""); setAttendanceTimeInput(""); setExtraOccurrences([]);
    setJobNumber(`JB-${String(jobs.length + 1 + newJobs.length).padStart(4, "0")}`);
    onCreated(primaryJob.id);
  }

  const sectionTitle =
    jobType === "randomPatrol" ? "Dispatch a random patrol"
    : jobType === "keyPickup" ? "Dispatch a key pickup"
    : jobType === "keyDropoff" ? "Dispatch a key drop off"
    : "Dispatch a new alarm response";
  const descriptionLabel = descriptionFieldLabel({ jobType });
  const descriptionPlaceholder =
    jobType === "randomPatrol" ? "e.g. Patrol perimeter and car park — check for signs of forced entry"
    : jobType === "keyPickup" ? "e.g. Collect master key from site manager's office"
    : jobType === "keyDropoff" ? "e.g. Drop key back in the lockbox at the front gate"
    : "e.g. Zone 4 motion sensor — loading dock";

  return (
    <div style={{ maxWidth: 560 }}>
      <div style={{ display: "flex", gap: 6, marginBottom: 16, flexWrap: "wrap" }}>
        {JOB_TYPES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setJobType(t.id)}
            style={{ padding: "7px 14px", borderRadius: 20, border: `1px solid ${jobType === t.id ? "var(--navy)" : "var(--border)"}`, background: jobType === t.id ? "var(--navy)" : "var(--panel)", color: jobType === t.id ? "#fff" : "var(--text-dim)", fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <SectionTitle icon={Send} title={sectionTitle} />
      <Field label="Site">
        <div style={{ display: "flex", gap: 8 }}>
          <input
            list="new-job-site-options"
            value={siteQuery}
            onChange={(e) => handleSiteQueryChange(e.target.value)}
            placeholder="Start typing a site name…"
            style={{ ...selectStyle, flex: 1 }}
          />
          <datalist id="new-job-site-options">
            {sites.map((s) => <option key={s.id} value={siteLabel(s)} />)}
          </datalist>
          <button
            type="button"
            onClick={() => { setAddingSite(true); setSiteId(""); }}
            style={{ ...secondaryBtn, whiteSpace: "nowrap" }}
          >
            <MapPin size={13} /> New site
          </button>
          {(siteQuery || addingSite) && (
            <button type="button" onClick={clearSite} title="Clear site" style={{ ...iconBtn, flexShrink: 0 }}>
              <X size={13} />
            </button>
          )}
        </div>
        {siteQuery && !site && !addingSite && (
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 6 }}>
            No matching site yet — click "New site" to add "{siteQuery}".
          </div>
        )}
      </Field>

      {addingSite && (
        <AddSiteInline zones={zones} initialName={site ? "" : siteQuery} monitoringCompanies={monitoringCompanies} bureaus={bureaus} sites={sites} onCancel={() => setAddingSite(false)} onAdded={handleSiteAdded} onUseExisting={handleUseExistingSite} />
      )}

      {site && !addingSite && (
        <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 14, display: "flex", gap: 14, flexWrap: "wrap" }}>
          <a href={mapsUrl(site.address)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--info)", textDecoration: "none" }}>
            <MapPin size={11} style={{ verticalAlign: -1 }} /> {site.address}
          </a>
          <span><Building2 size={11} style={{ verticalAlign: -1 }} /> {site.monitoringCo}</span>
          {site.bureau && <span>Bureau: {site.bureau}</span>}
          <span>{site.run}</span>
        </div>
      )}

      <div style={{ display: "flex", gap: 12 }}>
        <Field label="Job number" style={{ flex: 1 }}>
          <UpperInput value={jobNumber} onChange={setJobNumber} placeholder="Our own job reference" style={selectStyle} />
        </Field>
        <Field label="Order number (optional)" style={{ flex: 1 }}>
          <UpperInput value={orderNo} onChange={setOrderNo} placeholder="Client / monitoring company's reference" style={selectStyle} />
        </Field>
      </div>

      <Field label={descriptionLabel}>
        <UpperTextarea rows={3} value={description} onChange={setDescription} placeholder={descriptionPlaceholder} style={{ ...selectStyle, resize: "vertical", fontFamily: "var(--sans)" }} />
      </Field>

      <div style={{ display: "flex", gap: 12 }}>
        <Field label="Key number / code" style={{ flex: 1 }}><UpperInput value={keyInfo} onChange={setKeyInfo} style={selectStyle} /></Field>
        <Field label="Alarm code" style={{ width: 130 }}><UpperInput value={alarmCode} onChange={setAlarmCode} style={selectStyle} /></Field>
      </div>

      {(jobType === "keyPickup" || jobType === "keyDropoff") && (
        <Field label={`Due by (${jobType === "keyPickup" ? "pickup" : "drop off"} deadline)`} style={{ maxWidth: 180 }}>
          <Time24Input value={dueByTime} onChange={(e) => setDueByTime(e.target.value)} style={selectStyle} />
        </Field>
      )}

      {jobType === "randomPatrol" && (
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Number of patrols required" style={{ width: 200 }}>
            <input type="number" min={1} value={patrolsRequired} onChange={(e) => setPatrolsRequired(Math.max(1, parseInt(e.target.value, 10) || 1))} style={selectStyle} />
          </Field>
          <Field label="Complete within (hours)" style={{ width: 200 }}>
            <input type="number" min={0.5} step={0.5} value={patrolDurationHours} onChange={(e) => setPatrolDurationHours(Math.max(0.5, parseFloat(e.target.value) || 0.5))} style={selectStyle} />
          </Field>
        </div>
      )}

      <Field label="Dispatch to">
        <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} style={selectStyle}>
          <option value="">Select patrolman…</option>
          {rosteredOnThisRun.length > 0 && <optgroup label="Rostered on this run today">{rosteredOnThisRun.map((r) => <option key={r.loginName} value={r.loginName}>{r.displayName}{r.contactNumber ? ` · ${r.contactNumber}` : ""}</option>)}</optgroup>}
          {fallbackOnThisRun.length > 0 && <optgroup label="On this run">{fallbackOnThisRun.map((r) => <option key={r.loginName} value={r.loginName}>{r.displayName}{r.contactNumber ? ` · ${r.contactNumber}` : ""}</option>)}</optgroup>}
          {rosteredElsewhereToday.length > 0 && <optgroup label="Rostered today (other runs)">{rosteredElsewhereToday.map((r) => <option key={r.loginName} value={r.loginName}>{r.run} · {r.displayName}{r.contactNumber ? ` · ${r.contactNumber}` : ""}</option>)}</optgroup>}
          <optgroup label="All patrolmen">{patrolmenByRun.map((r) => <option key={r.loginName} value={r.loginName}>{r.run} · {r.displayName}{r.contactNumber ? ` · ${r.contactNumber}` : ""}</option>)}</optgroup>
          {providers.length > 0 && <optgroup label="Providers">{providers.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName}{p.contactNumber ? ` · ${p.contactNumber}` : ""}</option>)}</optgroup>}
        </select>
      </Field>

      {canSchedule && (
        <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)", marginBottom: 14 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}>
            <input type="checkbox" checked={isActuallyScheduled} onChange={(e) => setIsScheduled(e.target.checked)} />
            <Clock size={14} color="#0EA5E9" /> Schedule this for later instead of dispatching now
          </label>
          {isActuallyScheduled && (
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
              <Field label="Pop up on board/dashboard at" style={{ flex: "1 1 220px", marginBottom: 0 }}>
                <input type="datetime-local" value={scheduledForInput} onChange={(e) => setScheduledForInput(e.target.value)} style={selectStyle} />
              </Field>
              <Field label="Attendance due at" style={{ flex: "1 1 220px", marginBottom: 0 }}>
                <input type="datetime-local" value={attendanceTimeInput} onChange={(e) => setAttendanceTimeInput(e.target.value)} style={selectStyle} />
              </Field>
            </div>
          )}

          {isActuallyScheduled && extraOccurrences.map((o) => (
            <div key={o.id} style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
              <Field label="Job number" style={{ flex: "0 1 130px", marginBottom: 0 }}>
                <UpperInput value={o.jobNumber} onChange={(v) => updateOccurrence(o.id, { jobNumber: v })} style={selectStyle} />
              </Field>
              <Field label="Pop up at" style={{ flex: "1 1 220px", marginBottom: 0 }}>
                <input type="datetime-local" value={o.scheduledForInput} onChange={(e) => updateOccurrence(o.id, { scheduledForInput: e.target.value })} style={selectStyle} />
              </Field>
              <Field label="Attendance due at" style={{ flex: "1 1 220px", marginBottom: 0 }}>
                <input type="datetime-local" value={o.attendanceTimeInput} onChange={(e) => updateOccurrence(o.id, { attendanceTimeInput: e.target.value })} style={selectStyle} />
              </Field>
              <button type="button" onClick={() => removeOccurrence(o.id)} title="Remove this date" style={{ ...iconBtn, marginBottom: 0 }}>
                <X size={13} />
              </button>
            </div>
          ))}

          {isActuallyScheduled && (
            <button type="button" onClick={addOccurrence} style={{ ...secondaryBtn, marginTop: 10, fontSize: 12 }}>
              <CalendarDays size={13} /> Add another date
            </button>
          )}

          {isActuallyScheduled && hasDuplicateJobNumbers && (
            <div style={{ fontSize: 11, color: "var(--warn)", marginTop: 8, fontWeight: 600 }}>
              Two or more dates above share the same job number — fine if that's deliberate (e.g. the client's own reference is the same for every visit), otherwise give each one its own.
            </div>
          )}

          {isActuallyScheduled && (
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 8 }}>
              {extraOccurrences.length > 0 ? `All ${extraOccurrences.length + 1} jobs stay` : "Stays"} out of the live board, Scheduled jobs tab aside, and off {assigneeId ? "the patrolman's" : "their"} dashboard — no alert goes out — until each one's own pop-up time arrives.
            </div>
          )}
        </div>
      )}

      <button disabled={!canDispatch || dispatching} onClick={dispatch} style={{ ...primaryBtn, width: "100%", marginTop: 6, opacity: canDispatch && !dispatching ? 1 : 0.4, cursor: canDispatch && !dispatching ? "pointer" : "not-allowed" }}>
        <Send size={14} /> {dispatching
          ? (isActuallyScheduled ? "Scheduling…" : "Dispatching…")
          : isActuallyScheduled ? (extraOccurrences.length > 0 ? `Schedule ${extraOccurrences.length + 1} jobs` : "Schedule job")
          : jobType === "response" ? "Dispatch job" : `Dispatch ${jobTypeLabel(jobType).toLowerCase()}`}
      </button>
    </div>
  );
}

// A searchable "pick from the list, or add as a New Client" combobox for
// Monitoring/Bureau names. Filters as you type (closest starts-with
// matches first) so a long list is still fast to narrow down by just the
// first few letters; offers "+ New Client" the moment what's typed isn't
// already in the list, so an unlisted name is never a dead end. Typing
// alone never counts as a selection — onChange fires "" on every
// keystroke and only a real value once something is actually picked (from
// the list, or via New Client) — so callers that require a confirmed pick
// (see AddSiteInline) can't be satisfied by half-typed text left in the box.
function ComboSelect({ label, value, options, onChange, onNewClient, placeholder, style }) {
  const [query, setQuery] = useState(value || "");
  const [open, setOpen] = useState(false);
  // Index into the combined list of rows below the input — the filtered
  // matches, then the "+ New Client" row when it's showing — so arrow
  // keys and Enter can drive the list the same way a mouse does.
  const [highlight, setHighlight] = useState(0);
  const blurTimer = useRef(null);

  useEffect(() => { setQuery(value || ""); }, [value]);
  useEffect(() => () => { if (blurTimer.current) clearTimeout(blurTimer.current); }, []);

  const q = query.trim().toLowerCase();
  const matches = (q ? options.filter((o) => o.toLowerCase().includes(q)) : options)
    .slice()
    .sort((a, b) => {
      const aStarts = a.toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = b.toLowerCase().startsWith(q) ? 0 : 1;
      return aStarts - bStarts || a.localeCompare(b);
    })
    .slice(0, 30);
  const exactMatch = options.some((o) => o.toLowerCase() === q);
  const showNewClientRow = q && !exactMatch;
  const rowCount = matches.length + (showNewClientRow ? 1 : 0);

  // Re-anchors the highlight to the top row whenever what's being typed
  // (or the open/closed state) changes, so it never points at a row that
  // scrolled away or no longer exists after a keystroke re-filters the list.
  useEffect(() => { setHighlight(0); }, [query, open]);

  function select(name) {
    setQuery(name);
    onChange(name);
    setOpen(false);
  }

  function addAsNewClient() {
    const name = query.trim();
    if (!name) return;
    setQuery(name);
    onChange(name);
    onNewClient(name);
    setOpen(false);
  }

  function handleKeyDown(e) {
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (rowCount > 0) setHighlight((h) => (h + 1) % rowCount);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (rowCount > 0) setHighlight((h) => (h - 1 + rowCount) % rowCount);
    } else if (e.key === "Enter") {
      if (highlight < matches.length) {
        e.preventDefault();
        select(matches[highlight]);
      } else if (showNewClientRow && highlight === matches.length) {
        e.preventDefault();
        addAsNewClient();
      }
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  }

  return (
    <div style={{ position: "relative", ...style }}>
      <Field label={label}>
        <UpperInput
          value={query}
          onChange={(v) => { setQuery(v); onChange(""); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => { blurTimer.current = setTimeout(() => setOpen(false), 150); }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          style={selectStyle}
        />
      </Field>
      {open && (
        <div style={{ position: "absolute", zIndex: 20, top: "100%", left: 0, right: 0, marginTop: -8, background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 7, maxHeight: 220, overflowY: "auto", boxShadow: "0 4px 16px rgba(0,0,0,0.3)" }}>
          {matches.map((o, i) => (
            <div
              key={o}
              onMouseDown={() => select(o)}
              onMouseEnter={() => setHighlight(i)}
              style={{ padding: "8px 10px", cursor: "pointer", fontSize: 12.5, background: highlight === i ? "var(--accent-dim)" : "transparent" }}
            >
              {o}
            </div>
          ))}
          {matches.length === 0 && !q && <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-dim)" }}>Nothing in the list yet.</div>}
          {showNewClientRow && (
            <div
              onMouseDown={addAsNewClient}
              onMouseEnter={() => setHighlight(matches.length)}
              style={{ padding: "8px 10px", cursor: "pointer", fontSize: 12.5, color: "var(--accent)", fontWeight: 700, borderTop: matches.length ? "1px solid var(--border)" : "none", background: highlight === matches.length ? "var(--accent-dim)" : "transparent" }}
            >
              + New Client: "{query.trim()}"
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------------------- Inline "add a new site" (Control Room) ---------------------- */

// Ignores case/punctuation/spacing so "Storage King (Brookvale)" and
// "storage king brookvale" flag as the same site, without the false
// positives a looser "contains" match would give between genuinely
// different sites that just share a word (e.g. two different "Storage
// King" branches).
function normalizeSiteName(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function AddSiteInline({ zones, initialName = "", monitoringCompanies, bureaus, sites, onCancel, onAdded, onUseExisting }) {
  const blank = { name: initialName, address: "", poNumber: "", monitoringCo: "", monitoringEmail: "", bureau: "", run: zones[0] || "Unassigned", keyInfo: "", alarmCode: "" };
  const [form, setForm] = useState(blank);
  const [error, setError] = useState("");
  // The existing site a duplicate-name check just flagged — set only long
  // enough to show the "use existing?" prompt; save() itself decides
  // whether to show it, "create anyway" clears it and saves regardless.
  const [duplicateMatch, setDuplicateMatch] = useState(null);

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  function buildSite() {
    return {
      id: `site_${Date.now()}`,
      name: form.name.trim(),
      address: form.address.trim(),
      poNumber: form.poNumber.trim(),
      monitoringCo: form.monitoringCo.trim(),
      monitoringEmail: form.monitoringEmail.trim(),
      bureau: form.bureau.trim(),
      run: form.run,
      keyInfo: form.keyInfo.trim(),
      alarmCode: form.alarmCode.trim(),
    };
  }

  function save() {
    if (!form.name.trim() || !form.address.trim() || !form.monitoringCo.trim() || !form.bureau.trim()) {
      setError("Site name, address, monitoring company and bureau are all required.");
      return;
    }
    setError("");
    const nName = normalizeSiteName(form.name);
    const nAddress = normalizeSiteName(form.address);
    const match = sites.find((s) => normalizeSiteName(s.name) === nName || normalizeSiteName(s.address) === nAddress);
    if (match) {
      setDuplicateMatch({ site: match, nameMatches: normalizeSiteName(match.name) === nName, addressMatches: normalizeSiteName(match.address) === nAddress });
      return;
    }
    onAdded(buildSite());
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)", marginBottom: 14 }}>
      <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 10 }}>New site</div>
      <Field label="Site name"><UpperInput value={form.name} onChange={(v) => set("name", v)} style={selectStyle} /></Field>
      <Field label="Address"><UpperInput value={form.address} onChange={(v) => set("address", v)} placeholder="Street, suburb, state" style={selectStyle} /></Field>
      <div style={{ display: "flex", gap: 12 }}>
        <Field label="PO number" style={{ flex: 1 }}><UpperInput value={form.poNumber} onChange={(v) => set("poNumber", v)} style={selectStyle} /></Field>
        <Field label="Run / zone" style={{ width: 160 }}>
          <select value={form.run} onChange={(e) => set("run", e.target.value)} style={selectStyle}>
            <option value="Unassigned">Unassigned</option>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </Field>
      </div>
      <div style={{ display: "flex", gap: 12 }}>
        <ComboSelect
          label="Monitoring"
          value={form.monitoringCo}
          options={monitoringCompanies}
          placeholder="Search or add who dispatches the alarm to us"
          onChange={(v) => set("monitoringCo", v)}
          onNewClient={(name) => notifyNewClient("Monitoring", name, form.name.trim())}
          style={{ flex: 1 }}
        />
        <ComboSelect
          label="Bureau"
          value={form.bureau}
          options={bureaus}
          placeholder="Search or add who we invoice, if different"
          onChange={(v) => set("bureau", v)}
          onNewClient={(name) => notifyNewClient("Bureau", name, form.name.trim())}
          style={{ flex: 1 }}
        />
      </div>
      <Field label="Monitoring email (optional)"><input type="email" value={form.monitoringEmail} onChange={(e) => set("monitoringEmail", e.target.value)} placeholder="Where to send the outcome report" style={selectStyle} /></Field>
      <div style={{ display: "flex", gap: 12 }}>
        <Field label="Key / swipe card (optional)" style={{ flex: 1 }}><UpperInput value={form.keyInfo} onChange={(v) => set("keyInfo", v)} style={selectStyle} /></Field>
        <Field label="Alarm code (optional)" style={{ width: 130 }}><UpperInput value={form.alarmCode} onChange={(v) => set("alarmCode", v)} style={selectStyle} /></Field>
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={save} style={secondaryBtn}><MapPin size={13} /> Save site</button>
        <button onClick={onCancel} style={iconBtn}><X size={13} /></button>
      </div>

      {duplicateMatch && (
        <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }}>
          <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 420, maxWidth: "90%", padding: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <SectionTitle icon={AlertTriangle} title="Site already exists" small />
              <button onClick={() => setDuplicateMatch(null)} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 16, lineHeight: 1.5 }}>
              {duplicateMatch.nameMatches && duplicateMatch.addressMatches ? (
                <>A site named <b style={{ color: "var(--text)" }}>{duplicateMatch.site.name}</b> already exists at <b style={{ color: "var(--text)" }}>{duplicateMatch.site.address}</b>.</>
              ) : duplicateMatch.nameMatches ? (
                <>A site named <b style={{ color: "var(--text)" }}>{duplicateMatch.site.name}</b> already exists, at a different address: <b style={{ color: "var(--text)" }}>{duplicateMatch.site.address}</b>.</>
              ) : (
                <>A site already exists at this address — <b style={{ color: "var(--text)" }}>{duplicateMatch.site.name}</b> (<b style={{ color: "var(--text)" }}>{duplicateMatch.site.address}</b>).</>
              )}{" "}Use the existing site instead of creating a duplicate?
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button onClick={() => onUseExisting(duplicateMatch.site)} style={{ ...primaryBtn, justifyContent: "center" }}>
                <MapPin size={13} /> Use existing site
              </button>
              <button onClick={() => { setDuplicateMatch(null); onAdded(buildSite()); }} style={{ ...secondaryBtn, justifyContent: "center" }}>
                No, create a new site anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Prompted the moment Control Room opens a job whose patrolman has given
// an ETA longer than the site's SLA, and not already advised — a
// proactive heads-up (the patrolman said 90 minutes, the SLA is 60)
// rather than waiting for the SLA to actually lapse. "Not yet" just
// closes this viewing; it reappears next time the job is reopened until
// someone actually confirms monitoring's been told, since that's the
// one outcome worth recording.
function EtaDelayModal({ etaMinutes, slaMin, onAcknowledge, onDismiss }) {
  const [advisedTo, setAdvisedTo] = useState("");
  const canConfirm = advisedTo.trim();

  function confirm() {
    if (!canConfirm) return;
    onAcknowledge(advisedTo.trim());
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 400, maxWidth: "90%", padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <SectionTitle icon={AlertTriangle} title="Delay exceeds SLA" small />
          <button onClick={onDismiss} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 14, lineHeight: 1.5 }}>
          The patrolman's ETA (<b style={{ color: "var(--text)" }}>{etaMinutes} min</b>) is longer than this site's <b style={{ color: "var(--text)" }}>{slaMin}-minute</b> SLA. Have you advised monitoring about this delay?
        </div>
        <Field label="Who did you advise? (name)">
          <input
            value={advisedTo}
            onChange={(e) => setAdvisedTo(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirm(); }}
            placeholder="e.g. Sarah at SECOM"
            style={selectStyle}
            autoFocus
          />
        </Field>
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          <button onClick={onDismiss} style={secondaryBtn}>Not yet</button>
          <button
            onClick={confirm}
            disabled={!canConfirm}
            style={{ ...primaryBtn, flex: 1, justifyContent: "center", opacity: canConfirm ? 1 : 0.5, cursor: canConfirm ? "pointer" : "not-allowed" }}
          >
            <CheckCircle2 size={14} /> Confirm
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------- Operator job detail ---------------------- */

function JobDetailOperator({ job, jobs, patrolmen, providers, roster, session, persist, now, onBack, companyName, logoUrl }) {
  const [notes, setNotes] = useState(job.reviewNotes || job.outcomeNotes);
  const [showActionRequestForm, setShowActionRequestForm] = useState(false);
  const [actionRequestText, setActionRequestText] = useState("");
  const [delayText, setDelayText] = useState("");
  const [showEmail, setShowEmail] = useState(false);
  const [showCancelForm, setShowCancelForm] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelError, setCancelError] = useState("");
  // Flips the instant the internal photo-backup email for this cancellation
  // actually sends — see confirmCancel's own comment for why a retry after
  // that must never call sendPhotoBackupEmail a second time.
  const [cancelBackupSent, setCancelBackupSent] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [onsiteEdit, setOnsiteEdit] = useState(toLocalInputValue(job.onsiteTime));
  const [offsiteEdit, setOffsiteEdit] = useState(toLocalInputValue(job.offsiteTime));
  const [photos, setPhotos] = useState([]);
  const [photosLoaded, setPhotosLoaded] = useState(false);
  const [showEtaDelayModal, setShowEtaDelayModal] = useState(false);
  const [showEditJob, setShowEditJob] = useState(false);
  const [showReopenForm, setShowReopenForm] = useState(false);
  const [reopenReason, setReopenReason] = useState("");
  const [reopenBusy, setReopenBusy] = useState(false);
  const [photoUploadBusy, setPhotoUploadBusy] = useState(false);
  const operatorPhotoFileRef = useRef(null);
  const [editJobNumber, setEditJobNumber] = useState(job.jobNumber || "");
  const [editOrderNo, setEditOrderNo] = useState(job.orderNo || "");
  const [editDocketNo, setEditDocketNo] = useState(job.docketNo || "");
  const [editSiteName, setEditSiteName] = useState(job.siteName || "");
  const [editAddress, setEditAddress] = useState(job.address || "");
  const [editMonitoringCo, setEditMonitoringCo] = useState(job.monitoringCo || "");
  const [editBureau, setEditBureau] = useState(job.bureau || "");
  const [editDescription, setEditDescription] = useState(job.description || "");
  const showToast = useToast();

  useEffect(() => setNotes(job.reviewNotes || job.outcomeNotes), [job.id]);
  useEffect(() => {
    setShowActionRequestForm(false);
    setActionRequestText("");
  }, [job.id]);
  useEffect(() => {
    setShowReopenForm(false);
    setReopenReason("");
  }, [job.id]);
  useEffect(() => {
    setOnsiteEdit(toLocalInputValue(job.onsiteTime));
    setOffsiteEdit(toLocalInputValue(job.offsiteTime));
  }, [job.id, job.onsiteTime, job.offsiteTime]);
  // Reset the edit form to the job's current values whenever a different
  // job is opened, so stale edits from a previous job can't be saved onto
  // this one.
  useEffect(() => {
    setShowEditJob(false);
    setEditJobNumber(job.jobNumber || "");
    setEditOrderNo(job.orderNo || "");
    setEditDocketNo(job.docketNo || "");
    setEditSiteName(job.siteName || "");
    setEditAddress(job.address || "");
    setEditMonitoringCo(job.monitoringCo || "");
    setEditBureau(job.bureau || "");
    setEditDescription(job.description || "");
  }, [job.id]);

  // Fetched on demand, not part of the polled `jobs` prop — see jobPhotos.js.
  useEffect(() => {
    setPhotos([]);
    setPhotosLoaded(false);
    if (job.photoCount > 0) {
      fetchJobPhotos(job.id).then((p) => { setPhotos(p); setPhotosLoaded(true); });
    } else {
      setPhotosLoaded(true);
    }
  }, [job.id, job.photoCount]);

  const jobWithPhotos = { ...job, photos };

  async function downloadPdf() {
    setPdfBusy(true);
    try {
      await downloadJobAttendancePdf(jobWithPhotos, companyName, now, logoUrl, roster, patrolmen);
    } catch (e) {
      showToast("Couldn't generate the PDF — try again.", "error");
    }
    setPdfBusy(false);
  }

  const t = jobTiming(job, now);
  // Resolved against the roster (by this job's own dispatch date and
  // assignee) rather than trusting job.run/assigneeName as snapshotted at
  // dispatch time — see resolveJobRoster's own comment in reportUtils.js.
  const { run: resolvedRun, patrolmanName: resolvedPatrolman } = resolveJobRoster(job, roster);

  // `opts` forwards straight through to persist() — in particular
  // `{ throwOnError: true }`, used only by the "mark emailed" write below
  // (see EmailModal's onSent), where a write that silently fails and gets
  // optimistically shown as done anyway — the default, right tradeoff for
  // every other routine edit in this component — is how a job ends up
  // looking untouched on reopen after the client email has already gone
  // out, inviting a genuine duplicate send.
  function update(patch, opts) {
    const merged = { ...job, ...patch };
    // Stamped synchronously, inside the very same persisted object that
    // carries the triggering status change, rather than via a separate
    // follow-up update() after the email round-trip finished — see this
    // block's own comment below for why that gap let two close-together
    // status changes on the same job (most commonly "Mark reviewed"
    // immediately followed by "Prepare client email") both read
    // longAttendanceAlertedAt as still unset and each send their own
    // email, duplicating the alert for the same job.
    const shouldAlertLongAttendance = longAttendanceAlertNeeded(patch, merged);
    if (shouldAlertLongAttendance) merged.longAttendanceAlertedAt = new Date().toISOString();
    const updated = jobs.map((j) => (j.id === job.id ? merged : j));
    const result = persist(updated, opts);
    if (shouldAlertLongAttendance) {
      result
        .then(() => notifyLongAttendance(merged.id))
        .then((r) => {
          if (!r.ok) showToast(`Long-attendance alert for ${merged.jobNumber} couldn't be sent: ${r.error || "unknown error"}`, "error");
        })
        .catch(() => {});
    }
    return result;
  }

  // Merges a new entry into the job's activity log alongside whatever
  // else the patch is changing, so every operator action lands in one
  // persisted update rather than a separate round trip.
  function logAction(action, detail, patch = {}, opts) {
    return update({ ...patch, activityLog: [...(job.activityLog || []), logEntry(session, action, detail)] }, opts);
  }

  // Saves a correction to one already-submitted Random Patrol pass (see
  // RandomPatrolHistory/RandomPatrolRow) — replaces just that entry in
  // patrolLogs. Doesn't re-send that pass's backup email: same convention
  // as correcting a normal job's outcome after it's already been through
  // EmailModal, where the fix is saved and logged, not re-emailed.
  function savePatrolEdit(updatedEntry) {
    const newPatrolLogs = (job.patrolLogs || []).map((p) => (p.index === updatedEntry.index ? updatedEntry : p));
    return logAction("Patrol result corrected", `Patrol ${updatedEntry.index} of ${job.patrolsRequired || 0}`, { patrolLogs: newPatrolLogs });
  }

  // A Response job reaching a closed-with-results state — "Mark reviewed",
  // or going straight from "submitted" to "emailed" via "Prepare client
  // email" (both routes exist, see the buttons below) — is the one moment
  // the onsite/offsite times and the result are all final. If the
  // patrolman spent longer than usual actually on site, managers get a
  // heads-up email then and there rather than buried in tomorrow's daily
  // report. longAttendanceAlertedAt (stamped by update() above the moment
  // this returns true, not after the email actually sends) keeps a job
  // that's reviewed more than once — or corrected after the fact — from
  // alerting twice; the tradeoff is a failed send no longer gets a free
  // retry off some later status change, same as any other fire-and-forget
  // notification in this app (the operator still sees the toast below).
  function longAttendanceAlertNeeded(patch, merged) {
    if (patch.status !== "reviewed" && patch.status !== "emailed") return false;
    if (!isResponseJob(merged) || !merged.onsiteTime || !merged.offsiteTime || job.longAttendanceAlertedAt) return false;
    const minutesOnsite = Math.round((new Date(merged.offsiteTime).getTime() - new Date(merged.onsiteTime).getTime()) / 60000);
    return minutesOnsite > 25;
  }

  // A job with status "dispatched" is never an archived one (only
  // terminal jobs move to the archive — see jobArchive.js), so no extra
  // isArchived check is needed here.
  const etaMinutes = parseEtaMinutes(job.eta);
  const etaExceedsSla = isResponseJob(job) && job.status === "dispatched" && !!job.acknowledgedAt && etaMinutes !== null && etaMinutes > t.slaMin;

  // Prompts once per fresh view of a job whose stated ETA already exceeds
  // the SLA — proactive, ahead of the SLA actually lapsing, since by then
  // the delay is already known from what the patrolman said. "Not yet"
  // only closes this viewing (job.etaDelayAdvisedAt stays unset), so it
  // comes back next time the job is reopened until someone actually
  // confirms monitoring's been told.
  useEffect(() => {
    if (etaExceedsSla && !job.etaDelayAdvisedAt) setShowEtaDelayModal(true);
    // eslint-disable-next-line
  }, [job.id, job.eta, job.acknowledgedAt, job.etaDelayAdvisedAt]);

  function acknowledgeEtaDelay(advisedTo) {
    logAction(
      "Monitoring advised of ETA delay",
      `Advised ${advisedTo} — patrolman ETA ${etaMinutes}m exceeds ${t.slaMin}m SLA`,
      { etaDelayAdvisedAt: new Date().toISOString(), etaDelayAdvisedTo: advisedTo }
    );
    setShowEtaDelayModal(false);
  }

  const onsiteChanged = toLocalInputValue(job.onsiteTime) !== onsiteEdit;
  const offsiteChanged = toLocalInputValue(job.offsiteTime) !== offsiteEdit;

  function saveTimes() {
    const newOnsite = fromLocalInputValue(onsiteEdit);
    const newOffsite = fromLocalInputValue(offsiteEdit);
    const changes = [];
    if (onsiteChanged) changes.push(`Onsite ${fmtDateTime(job.onsiteTime)} → ${fmtDateTime(newOnsite)}`);
    if (offsiteChanged) changes.push(`Offsite ${fmtDateTime(job.offsiteTime)} → ${fmtDateTime(newOffsite)}`);
    if (!changes.length) return;
    logAction("Onsite/offsite time corrected", changes.join(" · "), { onsiteTime: newOnsite, offsiteTime: newOffsite });
  }

  const canSaveJobEdit = editJobNumber.trim() && editSiteName.trim() && editAddress.trim() && editDescription.trim();

  // Every field stays editable after dispatch, including the job number —
  // control room may need to correct any of it once more details come in.
  // Each changed field is logged individually so the activity log stays a
  // readable audit trail rather than one opaque "job edited" line.
  function saveJobDetails() {
    if (!canSaveJobEdit) return;
    const patch = {};
    const changes = [];
    function diff(label, key, newVal) {
      const oldVal = job[key] || "";
      const cleaned = newVal.trim();
      if (cleaned !== oldVal) {
        changes.push(`${label} "${oldVal || "—"}" → "${cleaned || "—"}"`);
        patch[key] = cleaned;
      }
    }
    diff("Job number", "jobNumber", editJobNumber);
    diff("Order No", "orderNo", editOrderNo);
    diff("Docket No", "docketNo", editDocketNo);
    diff("Site name", "siteName", editSiteName);
    diff("Address", "address", editAddress);
    diff("Monitoring company", "monitoringCo", editMonitoringCo);
    diff("Bureau", "bureau", editBureau);
    diff(descriptionFieldLabel(job, { short: true }), "description", editDescription);
    setShowEditJob(false);
    if (!changes.length) return;
    logAction("Job details edited", changes.join(" · "), patch);
    showToast("Job details updated.");
  }

  // Sequenced deliberately, each one awaited before the next starts.
  // notifyJobDispatch and notifyStandDown both do a server-side
  // read-modify-write on the same ops:jobs blob (to stamp an ackToken /
  // standDowns entry) — firing them concurrently with the reassignment
  // persist let a stale read from one silently overwrite the others'
  // change, sometimes reverting the reassignment entirely.
  async function reassign(loginName) {
    const p = patrolmen.find((a) => a.loginName === loginName) || providers.find((a) => a.loginName === loginName);
    if (!p || p.loginName === job.assigneeId) return;
    const previousLoginName = job.assigneeId;
    const previousName = job.assigneeName;
    const previousRole = job.assigneeRole;
    const todaysEntry = roster.find((r) => r.date === rosterDateISO() && r.patrolmanLoginName === loginName);
    await logAction(
      "Reassigned",
      previousName ? `From ${previousName} to ${p.displayName}` : `To ${p.displayName}`,
      { assigneeId: p.loginName, assigneeName: p.displayName, assigneeRole: p.role, run: (todaysEntry ? todaysEntry.run : p.run) || job.run }
    );
    const dispatchResult = await notifyJobDispatch({
      jobId: job.id,
      loginName: p.loginName,
      role: p.role,
      title: `Job reassigned to you — ${job.jobNumber}`,
      body: `${job.siteName} — tap Acknowledge to confirm receipt.`,
    });
    if (!dispatchResult.ok) {
      showToast(`Reassigned, but push notifications are down: ${dispatchResult.error || "unknown error"}`, "error");
    } else if (dispatchResult.total === 0) {
      showToast(`Reassigned, but that ${p.role === "provider" ? "provider" : "patrolman"} hasn't turned on job alerts.`, "error");
    } else if (dispatchResult.sent === 0) {
      showToast("Reassigned, but the push alert failed to deliver.", "error");
    }
    if (previousLoginName) {
      const standDownResult = await notifyStandDown({
        jobId: job.id,
        loginName: previousLoginName,
        role: previousRole,
        patrolmanName: previousName,
        reassignedToName: p.displayName,
      });
      if (!standDownResult.ok) {
        showToast(`${previousName} wasn't notified — push notifications are down: ${standDownResult.error || "unknown error"}`, "error");
      } else if (standDownResult.total === 0) {
        showToast(`${previousName} wasn't notified — they haven't turned on job alerts.`, "error");
      } else if (standDownResult.sent === 0) {
        showToast(`${previousName} wasn't notified — the push alert failed to deliver.`, "error");
      }
    }
  }

  // Sends a submitted job back to the patrolman for a correction/addition
  // instead of either accepting it (Mark reviewed) or rejecting it outright
  // (there's no such option) — logs the request, flips status so the
  // outcome form reopens on their end (see JobDetailPatrolman's `submitted`
  // gate), and pushes a notification the same way a fresh dispatch does.
  // Persisted before the push fires, same sequencing reason as reassign()
  // above.
  async function requestFurtherAction() {
    const text = actionRequestText.trim();
    if (!text) return;
    await logAction("Requested further action", text, {
      status: "needsAction",
      actionRequestText: text,
      actionRequestedAt: new Date().toISOString(),
      actionRequestedByName: session.displayName,
    });
    setShowActionRequestForm(false);
    setActionRequestText("");
    showToast("Sent back to the patrolman for further action.");
    const result = await notifyJobDispatch({
      jobId: job.id,
      loginName: job.assigneeId,
      role: job.assigneeRole || "patrolman",
      title: `Further action needed — ${job.jobNumber}`,
      body: text,
    });
    if (!result.ok) {
      showToast(`Sent back, but push notifications are down: ${result.error || "unknown error"}`, "error");
    } else if (result.total === 0) {
      showToast("Sent back, but the patrolman hasn't turned on job alerts.", "error");
    } else if (result.sent === 0) {
      showToast("Sent back, but the push alert failed to deliver.", "error");
    }
  }

  async function confirmCancel() {
    // See EmailModal's sendNow for why this is needed on top of the
    // button's own disabled={cancelBusy} — a fast double-click/double-tap
    // can invoke this a second time before React disables anything.
    if (cancelBusy) return;
    setCancelBusy(true);
    setCancelError("");
    const patch = {
      status: "cancelled", cancelReason: cancelReason.trim(), cancelledAt: new Date().toISOString(),
      cancelledByLoginName: session.loginName, cancelledByName: session.displayName,
    };
    // Skipped on a retry after a failed persist below — the backup email
    // already went out the first time, and sendPhotoBackupEmail has no
    // idea this is a resend, so calling it again would duplicate it (see
    // this function's own history: that's exactly how "we received 2
    // backup emails for the same job" happened on the cancel path — the
    // persist below used to be fire-and-forget, so a silent failure left
    // the job looking un-cancelled, and retrying resent the backup email
    // the user genuinely already had).
    let backupSent = cancelBackupSent;
    if (!backupSent) {
      const backup = await sendPhotoBackupEmail({ ...jobWithPhotos, ...patch }, companyName, now, logoUrl, roster, patrolmen);
      backupSent = backup.sent;
      if (backupSent) setCancelBackupSent(true);
    }
    if (backupSent) patch.photosBackedUpAt = new Date().toISOString();
    // throwOnError, retried with backoff, same reasoning and pattern as
    // EmailModal's onSent/confirmSent — once the backup email is out,
    // silently claiming "cancelled" without confirming the status write
    // actually landed is how the job keeps showing as cancellable and
    // invites exactly that duplicate.
    let cancelled = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        await logAction("Cancelled", cancelReason.trim(), patch, { throwOnError: true });
        cancelled = true;
      } catch (e) {
        lastErr = e;
      }
    }
    setCancelBusy(false);
    if (!cancelled) {
      // Safe to retry from here — cancelBackupSent (set above) means
      // pressing "Confirm cancel" again only retries the status write,
      // never a second backup email.
      setCancelError(
        `${backupSent ? "The backup email already went out, but t" : "T"}his job couldn't be marked cancelled (${lastErr?.message || "unknown error"}). Try "Confirm cancel" again — it won't resend the backup email — or refresh the board if it keeps failing.`
      );
      return;
    }
    setShowCancelForm(false);
    showToast("Job cancelled.");
  }

  function takeJob() {
    logAction("Took handling of job", "", { handlingLoginName: session.loginName, handlingName: session.displayName });
    showToast("You're now handling this job.");
  }

  // Undoes a cancellation (back to "dispatched", exactly as if it were
  // freshly dispatched — the cancel button only ever shows before a
  // patrolman submits an outcome, so there's never outcome data to
  // preserve here) or reopens a closed/emailed job (back to "reviewed", so
  // the times/notes/result/photos below become editable again and
  // "Prepare client email" reappears, same as any other reviewed job).
  // Only offered while the job is still on the live board (see isArchived)
  // — once a job's 48h sweep runs its photos are already emailed as a
  // backup and deleted from Supabase, so there'd be nothing left to edit
  // back into.
  //
  // reopenCount goes up by one every time — it's what jobRevisionLabel
  // (reportUtils.js) turns into "— UPDATED (revision N)" on every email
  // this job's close/cancel flow sends from here on (backup email, client
  // advice email), so a second email for the same job number reads as a
  // correction rather than an unexplained duplicate of one already filed.
  async function confirmReopen() {
    setReopenBusy(true);
    const wasCancelled = job.status === "cancelled";
    const detail = [
      wasCancelled ? "Cancellation undone — back to dispatched" : "Closed job reverted to reviewed for corrections",
      reopenReason.trim() ? `Reason: ${reopenReason.trim()}` : null,
    ].filter(Boolean).join(" — ");
    await logAction("Reopened", detail, { status: wasCancelled ? "dispatched" : "reviewed", reopenCount: (job.reopenCount || 0) + 1 });
    setReopenBusy(false);
    setShowReopenForm(false);
    setReopenReason("");
    showToast("Job reopened.");
  }

  // Lets control room attach photos a patrolman sent through some other
  // channel (text, WhatsApp, email) straight onto the job record, instead
  // of only ever being able to view what the patrolman's own app uploaded.
  // Same compress-then-upload-original pipeline as the patrolman app's own
  // gallery picker (see handleGalleryFiles in JobDetailPatrolman) — plain,
  // unwatermarked, since this isn't a live on-site capture either.
  async function handleOperatorPhotoFiles(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length || isArchived) return;
    setPhotoUploadBusy(true);
    const added = [];
    for (const f of files.slice(0, MAX_ATTENDANCE_PHOTOS - photos.length)) {
      try {
        const [photo, originalPath] = await Promise.all([resizePhotoPlain(f), uploadOriginalPhoto(job.id, f)]);
        added.push(originalPath ? { ...photo, originalPath } : photo);
      } catch (err) { /* skip bad file */ }
    }
    if (added.length) {
      const merged = [...photos, ...added];
      try {
        await persistJobPhotos(job.id, merged);
        setPhotos(merged);
        await logAction("Added photo(s)", `${added.length} photo${added.length !== 1 ? "s" : ""} uploaded by ${session.displayName}`, { photoCount: merged.length });
        showToast(`${added.length} photo${added.length !== 1 ? "s" : ""} added.`);
      } catch (err) {
        showToast("Couldn't save the uploaded photo(s) — try again.", "error");
      }
    }
    setPhotoUploadBusy(false);
  }

  const isHandling = job.handlingLoginName === session.loginName;
  // Not in the live `jobs` array means the daily archive sweep already
  // moved it off the board (see jobArchive.js) — still viewable with its
  // photos, but every mutation here writes back to `ops:jobs`, which no
  // longer has a matching entry, so edits would silently go nowhere.
  const isArchived = !jobs.some((j) => j.id === job.id);

  // A scheduled job hasn't actually dispatched yet — none of the above
  // (reassign-with-push, onsite/offsite, review, email, the live cancel
  // flow) applies before it pops, so this gets its own small, self-
  // contained view instead of branching dozens of places through the
  // rest of this component.
  if (job.status === "scheduled") {
    return (
      <ScheduledJobView job={job} jobs={jobs} patrolmen={patrolmen} providers={providers} roster={roster} session={session} persist={persist} onBack={onBack} />
    );
  }

  return (
    <div style={{ maxWidth: 640 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <button onClick={onBack} style={backBtn}><ArrowLeft size={13} /> Back to board</button>
        <div style={{ display: "flex", gap: 8 }}>
          {!isArchived && (
            <button onClick={() => setShowEditJob((v) => !v)} style={secondaryBtn}>
              <Pencil size={13} /> {showEditJob ? "Close edit" : "Edit details"}
            </button>
          )}
          <button onClick={downloadPdf} disabled={pdfBusy || !photosLoaded} style={{ ...secondaryBtn, opacity: pdfBusy || !photosLoaded ? 0.6 : 1 }}>
            <Download size={13} /> {pdfBusy ? "Generating…" : !photosLoaded ? "Loading…" : "Download attendance PDF"}
          </button>
        </div>
      </div>
      <JobHeader job={job} />

      <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
        <DetailRow icon={Building2} label="Monitoring company" value={job.monitoringCo} />
        <DetailRow icon={Building2} label="Bureau" value={job.bureau} />
        <DetailRow icon={KeyRound} label="Key info" value={job.keyInfo} />
        <DetailRow icon={KeyRound} label="Alarm code" value={job.alarmCode} />
        <DetailRow icon={FileText} label={descriptionFieldLabel(job)} value={job.description} />
        {(job.jobType === "keyPickup" || job.jobType === "keyDropoff") && job.dueBy && (
          <DetailRow icon={Clock} label="Due by" value={fmtDateTime(job.dueBy)} />
        )}
        {job.jobType === "randomPatrol" && job.patrolsRequired > 0 && (
          <DetailRow icon={RotateCcw} label="Patrols" value={`${patrolProgress(job).completed} of ${job.patrolsRequired} completed${job.patrolWindowEnd ? ` — due by ${fmtDateTime(job.patrolWindowEnd)}` : ""}`} />
        )}
      </div>

      {showEditJob && !isArchived && (
        <div style={{ marginTop: 14, padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)" }}>
          <SectionTitle icon={Pencil} title="Edit job details" small />
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 10 }}>
            <Field label="Job number" style={{ flex: "1 1 140px" }}>
              <UpperInput value={editJobNumber} onChange={setEditJobNumber} style={selectStyle} />
            </Field>
            <Field label="Order No" style={{ flex: "1 1 140px" }}>
              <UpperInput value={editOrderNo} onChange={setEditOrderNo} style={selectStyle} />
            </Field>
            <Field label="Docket No" style={{ flex: "1 1 140px" }}>
              <UpperInput value={editDocketNo} onChange={setEditDocketNo} style={selectStyle} />
            </Field>
          </div>
          <Field label="Site name">
            <UpperInput value={editSiteName} onChange={setEditSiteName} style={selectStyle} />
          </Field>
          <Field label="Address">
            <UpperInput value={editAddress} onChange={setEditAddress} style={selectStyle} />
          </Field>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <Field label="Monitoring company" style={{ flex: "1 1 160px" }}>
              <UpperInput value={editMonitoringCo} onChange={setEditMonitoringCo} style={selectStyle} />
            </Field>
            <Field label="Bureau" style={{ flex: "1 1 160px" }}>
              <UpperInput value={editBureau} onChange={setEditBureau} style={selectStyle} />
            </Field>
          </div>
          <Field label={descriptionFieldLabel(job)}>
            <UpperTextarea rows={2} value={editDescription} onChange={setEditDescription} style={{ ...selectStyle, resize: "vertical", fontFamily: "var(--sans)" }} />
          </Field>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={saveJobDetails} disabled={!canSaveJobEdit} style={{ ...primaryBtn, opacity: canSaveJobEdit ? 1 : 0.5, cursor: canSaveJobEdit ? "pointer" : "not-allowed" }}>
              <CheckCircle2 size={14} /> Save changes
            </button>
            <button onClick={() => setShowEditJob(false)} style={secondaryBtn}>Cancel</button>
          </div>
        </div>
      )}

      {isArchived && (
        <div style={{ marginTop: 12, padding: "8px 12px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)", fontSize: 12, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 7 }}>
          <Archive size={13} /> Archived — closed 48h+ ago and off the live board. View only; details and photos are still here, but changes on this screen won't be saved.
        </div>
      )}

      {!isArchived && (job.status === "cancelled" || job.status === "emailed") && (
        <div style={{ marginTop: 12 }}>
          {!showReopenForm ? (
            <button onClick={() => setShowReopenForm(true)} style={secondaryBtn}>
              <RotateCcw size={13} /> Reopen job
            </button>
          ) : (
            <div style={{ padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)" }}>
              <div style={{ fontSize: 12.5, marginBottom: 8 }}>
                {job.status === "cancelled"
                  ? "This undoes the cancellation and puts the job back to dispatched, as if it's still active."
                  : "This reverts the job from closed back to reviewed, so the times, notes, result and photos can be corrected and the client email re-prepared."}
              </div>
              <UpperTextarea rows={2} value={reopenReason} onChange={setReopenReason} placeholder="Why is this being reopened? (optional, recorded in the activity log)" style={{ ...selectStyle, resize: "vertical" }} />
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button onClick={confirmReopen} disabled={reopenBusy} style={{ ...primaryBtn, opacity: reopenBusy ? 0.6 : 1, cursor: reopenBusy ? "not-allowed" : "pointer" }}>
                  <RotateCcw size={14} /> {reopenBusy ? "Reopening…" : "Confirm reopen"}
                </button>
                <button onClick={() => { setShowReopenForm(false); setReopenReason(""); }} disabled={reopenBusy} style={secondaryBtn}>Never mind</button>
              </div>
            </div>
          )}
        </div>
      )}

      <div style={{ marginTop: 16, overflowX: "auto", paddingBottom: 4 }}>
        <JobProgressBar job={job} />
      </div>

      {job.dispatchedByName && (
        <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: "var(--text-dim)" }}>
          <span>Dispatched by <b style={{ color: "var(--text)" }}>{job.dispatchedByName}</b></span>
          <span>·</span>
          <span>Handling: <b style={{ color: isHandling ? "var(--ok)" : "var(--text)" }}>{job.handlingName}</b>{isHandling ? " (you)" : ""}</span>
          {!isHandling && !isArchived && (
            <button onClick={takeJob} style={{ ...secondaryBtn, padding: "4px 10px", fontSize: 11.5 }}>Take this job</button>
          )}
        </div>
      )}

      {!job.onsiteTime && job.status !== "cancelled" && (
        <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          {job.acknowledgedAt ? (
            <span style={{ color: "var(--ok)", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <CheckCircle2 size={13} /> Acknowledged by {resolvedPatrolman} at {fmtTime(job.acknowledgedAt)}
              {job.eta && <> — ETA <b>{job.eta.label === "Other" ? job.eta.detail : job.eta.label}</b></>}
              <EtaChip job={job} now={now} />
            </span>
          ) : (
            <span style={{ color: "var(--warn)", display: "flex", alignItems: "center", gap: 6 }}>
              <Bell size={13} /> Not yet acknowledged by {resolvedPatrolman}
            </span>
          )}
        </div>
      )}

      <div style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4 }}>Attending patrolman</span>
        {isArchived ? (
          <span style={{ fontSize: 12.5 }}>{resolvedPatrolman}</span>
        ) : (
          <select value={job.assigneeId} onChange={(e) => reassign(e.target.value)} style={{ ...selectStyle, width: "auto", padding: "6px 10px", fontSize: 12.5 }}>
            <optgroup label="Patrolmen">{patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName} · {p.loginName}</option>)}</optgroup>
            {providers.length > 0 && <optgroup label="Providers">{providers.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName} · {p.loginName}</option>)}</optgroup>}
          </select>
        )}
        {job.status === "dispatched" && !isArchived && (
          <button onClick={() => setShowCancelForm((v) => !v)} style={{ ...iconBtn, width: "auto", padding: "6px 10px", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--breach)", marginLeft: "auto" }}>
            <Ban size={13} /> Cancel job
          </button>
        )}
      </div>

      {job.standDowns?.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 12 }}>
          {job.standDowns[job.standDowns.length - 1].acknowledgedAt ? (
            <span style={{ color: "var(--ok)", display: "flex", alignItems: "center", gap: 6 }}>
              <CheckCircle2 size={13} /> {job.standDowns[job.standDowns.length - 1].patrolmanName} acknowledged the reassignment at {fmtTime(job.standDowns[job.standDowns.length - 1].acknowledgedAt)}
            </span>
          ) : (
            <span style={{ color: "var(--warn)", display: "flex", alignItems: "center", gap: 6 }}>
              <Bell size={13} /> Waiting on {job.standDowns[job.standDowns.length - 1].patrolmanName} to acknowledge being taken off this job
            </span>
          )}
        </div>
      )}

      {showCancelForm && (
        <div style={{ marginTop: 12, padding: 14, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
            <Ban size={14} /> Cancel this job — the patrolman will be notified to stand down
          </div>
          <UpperTextarea rows={2} value={cancelReason} onChange={setCancelReason} placeholder="e.g. Monitoring advised stand down — client cancelled the alarm" style={{ ...selectStyle, resize: "vertical" }} />
          {cancelError && <div style={{ color: "#B91C1C", fontSize: 12, fontWeight: 600, marginTop: 8 }}>{cancelError}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button onClick={confirmCancel} disabled={cancelBusy} style={{ ...primaryBtn, background: "var(--breach)", opacity: cancelBusy ? 0.6 : 1, cursor: cancelBusy ? "not-allowed" : "pointer" }}>
              <Ban size={14} /> {cancelBusy ? "Cancelling…" : "Confirm cancel"}
            </button>
            <button onClick={() => setShowCancelForm(false)} disabled={cancelBusy} style={secondaryBtn}>Never mind</button>
          </div>
        </div>
      )}

      {job.status === "cancelled" && (
        <div style={{ marginTop: 16, padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", fontSize: 12.5 }}>
          <b style={{ color: "var(--text-dim)" }}>Cancelled</b> · {fmtDateTime(job.cancelledAt)}{job.cancelReason ? ` — ${job.cancelReason}` : ""}
        </div>
      )}

      {isResponseJob(job) && job.status === "dispatched" && t.level === "breach" && !job.delayReason && (
        <div style={{ marginTop: 16, padding: 14, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
            <AlertTriangle size={14} /> Response time exceeded — log a reason and advise the client
          </div>
          <UpperTextarea rows={2} value={delayText} onChange={setDelayText} placeholder="e.g. Traffic incident on route, ETA 15 min — client notified by phone at 21:42" style={{ ...selectStyle, resize: "vertical" }} />
          <button disabled={!delayText.trim()} onClick={() => logAction("Delay logged", delayText.trim(), { delayReason: delayText.trim(), delayLoggedAt: new Date().toISOString() })} style={{ ...primaryBtn, marginTop: 8, opacity: delayText.trim() ? 1 : 0.4 }}>
            Save delay reason
          </button>
        </div>
      )}

      {job.delayReason && (
        <div style={{ marginTop: 16, padding: 12, borderRadius: 8, border: "1px solid var(--warn)55", background: "#FFFBEB", fontSize: 12.5 }}>
          <b style={{ color: "var(--warn)" }}>Delay logged</b> · {fmtTime(job.delayLoggedAt)} — {job.delayReason}
        </div>
      )}

      {job.jobType === "randomPatrol" && job.status !== "cancelled" && (
        <div style={{ marginTop: 18 }}>
          <SectionTitle icon={RotateCcw} title="Random patrols" small />
          <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 10 }}>
            {patrolProgress(job).completed} of {job.patrolsRequired || 0} patrols completed{job.patrolWindowEnd ? ` — due by ${fmtDateTime(job.patrolWindowEnd)}` : ""}. Each pass below has its own onsite/offsite time, outcome, docket and photos, and already emailed its own backup the moment it was submitted — open one to review or correct it, no need to wait for the whole job to finish.
          </div>
          <RandomPatrolHistory job={job} onSavePatrol={savePatrolEdit} />
        </div>
      )}
      {job.status === "dispatched" && job.jobType !== "randomPatrol" && !job.onsiteTime && <div style={{ marginTop: 18, color: "var(--text-dim)", fontSize: 13 }}>Waiting on patrolman to arrive onsite.</div>}
      {job.status === "dispatched" && job.jobType !== "randomPatrol" && job.onsiteTime && <div style={{ marginTop: 18, color: "var(--text-dim)", fontSize: 13 }}>Patrolman marked onsite at {fmtTime(job.onsiteTime)} — awaiting outcome submission.</div>}

      {(job.onsiteLocation || job.offsiteLocation) && (
        <div style={{ marginTop: 18 }}>
          <SectionTitle icon={MapPin} title="Patrolman location" small />
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 8 }}>
            {job.onsiteLocation && (
              <div>
                <div style={{ fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4 }}>Onsite</div>
                <MapSnap lat={job.onsiteLocation.lat} lon={job.onsiteLocation.lon} />
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  <a href={mapsUrlLatLon(job.onsiteLocation.lat, job.onsiteLocation.lon)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--info)", textDecoration: "none" }}>
                    {job.onsiteLocationName || formatLocation(job.onsiteLocation)} ↗
                  </a>
                </div>
              </div>
            )}
            {job.offsiteLocation && (
              <div>
                <div style={{ fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4 }}>Offsite</div>
                <MapSnap lat={job.offsiteLocation.lat} lon={job.offsiteLocation.lon} />
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  <a href={mapsUrlLatLon(job.offsiteLocation.lat, job.offsiteLocation.lon)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--info)", textDecoration: "none" }}>
                    {job.offsiteLocationName || formatLocation(job.offsiteLocation)} ↗
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {job.status !== "dispatched" && job.status !== "cancelled" && (
        <div style={{ marginTop: 18 }}>
          <SectionTitle icon={CheckCircle2} title="Outcome" small />
          {job.status === "needsAction" && (
            <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", marginBottom: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 4 }}>
                <AlertTriangle size={14} /> Waiting on the patrolman
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text)" }}>{job.actionRequestText}</div>
              {job.actionRequestedByName && (
                <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 4 }}>
                  — {job.actionRequestedByName}{job.actionRequestedAt ? `, ${fmtDateTime(job.actionRequestedAt)}` : ""}
                </div>
              )}
            </div>
          )}
          {job.jobType === "randomPatrol" ? (
            <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 10 }}>
              All {job.patrolsRequired || 0} patrols completed — see the Random patrols section above for each pass's own result, photos and docket, and to correct one if needed.
            </div>
          ) : (
            <>
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 6 }}>
                {isArchived ? (
                  <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                    Onsite {fmtDateTime(job.onsiteTime)} · Offsite {fmtDateTime(job.offsiteTime)}
                  </div>
                ) : (
                  <>
                    <div>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 3 }}>Onsite</div>
                      <input type="datetime-local" value={onsiteEdit} onChange={(e) => setOnsiteEdit(e.target.value)} style={{ ...selectStyle, width: "auto", padding: "5px 8px", fontSize: 12 }} />
                    </div>
                    <div>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 3 }}>Offsite</div>
                      <input type="datetime-local" value={offsiteEdit} onChange={(e) => setOffsiteEdit(e.target.value)} style={{ ...selectStyle, width: "auto", padding: "5px 8px", fontSize: 12 }} />
                    </div>
                    {(onsiteChanged || offsiteChanged) && (
                      <button onClick={saveTimes} style={{ ...primaryBtn, padding: "6px 12px", fontSize: 12 }}><CheckCircle2 size={13} /> Save times</button>
                    )}
                  </>
                )}
                <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                  {isResponseJob(job)
                    ? `response time ${jobTiming(job, now).elapsed}m (SLA ${jobTiming(job, now).slaMin}m)`
                    : job.dueBy ? `due by ${fmtDateTime(job.dueBy)}` : null}
                </div>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 10 }}>
                Docket No: <b style={{ color: "var(--text)" }}>{job.docketNo || "—"}</b>
              </div>
            </>
          )}
          {isArchived ? (
            <div style={{ ...selectStyle, minHeight: 84, whiteSpace: "pre-wrap", color: "var(--text)" }}>{notes || "—"}</div>
          ) : (
            <UpperTextarea rows={4} value={notes} onChange={setNotes} placeholder={job.jobType === "randomPatrol" ? "Optional overall summary for the client — each patrol's own findings are listed above." : undefined} style={{ ...selectStyle, resize: "vertical" }} />
          )}
          {job.jobType !== "randomPatrol" && isArchived && photosLoaded && photos.length === 0 && job.photoCount > 0 && (
            <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 8 }}>
              <Camera size={12} style={{ verticalAlign: -1, marginRight: 4 }} />
              {job.photoCount} attendance photo{job.photoCount !== 1 ? "s" : ""} — emailed as a backup and removed once this job was archived.
            </div>
          )}
          {job.jobType !== "randomPatrol" && photos.length > 0 && (
            <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
              {photos.map((p, i) => (
                <div key={i} style={{ width: 100 }}>
                  <img
                    src={p.dataUrl}
                    alt="attendance evidence"
                    onClick={() => openDataUrlImage(p.dataUrl)}
                    title="Click to open full size in a new tab"
                    style={{ width: 100, height: 100, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", cursor: "pointer" }}
                  />
                  <div style={{ fontSize: 9.5, color: "var(--text-dim)", marginTop: 3, lineHeight: 1.3 }}>
                    {p.ts ? fmtDateTime(p.ts) : ""}
                    {p.location && (
                      <>
                        {" · "}
                        <a href={mapsUrlLatLon(p.location.lat, p.location.lon)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--info)", textDecoration: "none" }}>
                          {p.locationName || formatLocation(p.location)}
                        </a>
                      </>
                    )}
                  </div>
                  {p.originalPath && (
                    <div
                      onClick={() => openOriginalPhoto(p.originalPath, showToast)}
                      title="Open the full-resolution original from the patrolman's phone — useful if this preview looks compressed or trimmed"
                      style={{ fontSize: 9.5, color: "var(--accent)", cursor: "pointer", marginTop: 2 }}
                    >
                      View original
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {job.jobType !== "randomPatrol" && !isArchived && photos.length < MAX_ATTENDANCE_PHOTOS && (
            <div style={{ marginTop: 10 }}>
              <button
                onClick={() => operatorPhotoFileRef.current?.click()}
                disabled={photoUploadBusy}
                style={{ ...secondaryBtn, padding: "6px 12px", fontSize: 12, opacity: photoUploadBusy ? 0.6 : 1, cursor: photoUploadBusy ? "not-allowed" : "pointer" }}
              >
                <Camera size={13} /> {photoUploadBusy ? "Uploading…" : "Add photo(s)"}
              </button>
              <input ref={operatorPhotoFileRef} type="file" accept="image/*" multiple hidden onChange={handleOperatorPhotoFiles} />
            </div>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
            {!isArchived && notes !== (job.reviewNotes || job.outcomeNotes) && (
              <button onClick={() => logAction("Results updated", notes.trim(), { reviewNotes: notes })} style={primaryBtn}><CheckCircle2 size={14} /> Save changes</button>
            )}
            {!isArchived && job.status === "submitted" && <button onClick={() => logAction("Marked reviewed", "", { status: "reviewed", reviewNotes: notes })} style={secondaryBtn}><CheckCircle2 size={14} /> Mark reviewed</button>}
            {!isArchived && job.status === "submitted" && job.jobType !== "randomPatrol" && !showActionRequestForm && (
              <button onClick={() => setShowActionRequestForm(true)} style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)" }}><AlertTriangle size={14} /> Need further action</button>
            )}
            {!isArchived && (job.status === "reviewed" || job.status === "submitted") && <button onClick={() => { logAction("Prepared client email", "", { reviewNotes: notes }); setShowEmail(true); }} style={primaryBtn}><Mail size={14} /> Prepare client email</button>}
            {job.status === "emailed" && (
              <span style={{ color: "var(--ok)", fontSize: 12.5, display: "flex", alignItems: "center", gap: 6 }}>
                <CheckCircle2 size={14} /> {job.emailSentByApp ? `Emailed to client ${fmtDateTime(job.emailedAt)}` : `Marked sent ${fmtDateTime(job.emailedAt)}`}
              </span>
            )}
          </div>
          {!isArchived && showActionRequestForm && (
            <div style={{ marginTop: 12, padding: 14, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
                <AlertTriangle size={14} /> What does the patrolman need to fix or add?
              </div>
              <UpperTextarea
                rows={2}
                value={actionRequestText}
                onChange={setActionRequestText}
                placeholder="e.g. Please confirm which door was forced and add a photo of it."
                style={{ ...selectStyle, resize: "vertical" }}
              />
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button
                  onClick={requestFurtherAction}
                  disabled={!actionRequestText.trim()}
                  style={{ ...primaryBtn, background: "var(--breach)", opacity: actionRequestText.trim() ? 1 : 0.5, cursor: actionRequestText.trim() ? "pointer" : "not-allowed" }}
                >
                  <AlertTriangle size={14} /> Send back to patrolman
                </button>
                <button onClick={() => { setShowActionRequestForm(false); setActionRequestText(""); }} style={secondaryBtn}>Never mind</button>
              </div>
            </div>
          )}
        </div>
      )}

      <JobChatPanel
        jobId={job.id}
        session={session}
        closed={isArchived || job.status === "emailed" || job.status === "cancelled"}
        embeddedChat={isArchived ? (job.chat || []) : undefined}
      />

      <ActivityLogSection log={job.activityLog} />

      {showEtaDelayModal && (
        <EtaDelayModal
          etaMinutes={etaMinutes}
          slaMin={t.slaMin}
          onAcknowledge={acknowledgeEtaDelay}
          onDismiss={() => setShowEtaDelayModal(false)}
        />
      )}

      {showEmail && (
        <EmailModal
          job={{ ...jobWithPhotos, reviewNotes: notes }}
          companyName={companyName}
          now={now}
          roster={roster}
          patrolmen={patrolmen}
          logoUrl={logoUrl}
          onClose={() => setShowEmail(false)}
          // Awaited (and throwOnError'd) by EmailModal itself — it's the
          // one place in this component where a silently-failed write is
          // unacceptable, since the client email it follows has already,
          // irreversibly, gone out by the time this runs. See EmailModal's
          // own sendNow()/markSentWithoutEmail() for how a failure here is
          // surfaced instead of just closing the modal as if nothing went
          // wrong.
          onSent={({ clientEmail, emailSentByApp, photosBackedUp }) => logAction(
            emailSentByApp ? "Client email sent" : "Client email marked sent", clientEmail,
            {
              status: "emailed", emailedAt: new Date().toISOString(), reviewNotes: notes, clientEmail, emailSentByApp,
              ...(photosBackedUp ? { photosBackedUpAt: new Date().toISOString() } : {}),
            },
            { throwOnError: true }
          )}
        />
      )}
    </div>
  );
}

// The detail view for a job still in "scheduled" state — before it pops
// (see promote-scheduled-jobs.js), none of JobDetailOperator's live-job
// machinery (reassign-with-push, onsite/offsite, review, email, archive)
// applies, so this is a small, self-contained view rather than another
// branch threaded through that component. Reassigning or rescheduling
// here never pushes anything to the patrolman — that only ever happens
// once the job actually dispatches, exactly once, at the pop-up time (or
// immediately, via "Dispatch now" below).
function ScheduledJobView({ job, jobs, patrolmen, providers, roster, session, persist, onBack }) {
  const showToast = useToast();
  const [assigneeId, setAssigneeId] = useState(job.assigneeId || "");
  const [scheduledForInput, setScheduledForInput] = useState(toLocalInputValue(job.scheduledFor));
  const [attendanceTimeInput, setAttendanceTimeInput] = useState(toLocalInputValue(job.attendanceTime));
  const [description, setDescription] = useState(job.description || "");
  const isRandomPatrol = job.jobType === "randomPatrol";
  const [patrolsRequired, setPatrolsRequired] = useState(job.patrolsRequired || 1);
  const [patrolDurationHours, setPatrolDurationHours] = useState(job.patrolDurationHours || 1);
  const [showCancelForm, setShowCancelForm] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [busy, setBusy] = useState(false);

  function update(patch) {
    const updated = jobs.map((j) => (j.id === job.id ? { ...j, ...patch } : j));
    return persist(updated);
  }
  function logAction(action, detail, patch = {}) {
    return update({ ...patch, activityLog: [...(job.activityLog || []), logEntry(session, action, detail)] });
  }

  const patrolmenByRun = [...patrolmen].sort(compareByRunThenName);
  const assignee = patrolmen.find((p) => p.loginName === assigneeId) || providers.find((p) => p.loginName === assigneeId);
  const scheduledForIso = fromLocalInputValue(scheduledForInput);
  const attendanceTimeIso = fromLocalInputValue(attendanceTimeInput);
  const canSave = assigneeId && scheduledForIso && attendanceTimeIso && description.trim()
    && (!isRandomPatrol || (patrolsRequired > 0 && patrolDurationHours > 0));
  // Compared via the same "local" string form the inputs themselves hold
  // (see toLocalInputValue/fromLocalInputValue's own comment and
  // saveTimes()'s onsiteChanged/offsiteChanged above) rather than two ISO
  // strings, so a value that round-trips through the date picker without
  // actually changing can never register as "changed".
  const assigneeChanged = assigneeId !== (job.assigneeId || "");
  const scheduledForChanged = scheduledForInput !== toLocalInputValue(job.scheduledFor);
  const attendanceTimeChanged = attendanceTimeInput !== toLocalInputValue(job.attendanceTime);
  const descriptionChanged = description.trim() !== (job.description || "");
  const patrolsRequiredChanged = isRandomPatrol && Number(patrolsRequired) !== (job.patrolsRequired || 0);
  const patrolDurationChanged = isRandomPatrol && Number(patrolDurationHours) !== (job.patrolDurationHours || 0);
  const hasChanges = assigneeChanged || scheduledForChanged || attendanceTimeChanged || descriptionChanged || patrolsRequiredChanged || patrolDurationChanged;

  async function saveChanges() {
    if (!canSave || busy || !hasChanges) return;
    const changes = [];
    const patch = {};
    if (assigneeChanged) {
      changes.push(`Reassigned to ${assignee?.displayName || assigneeId}`);
      patch.assigneeId = assignee.loginName;
      patch.assigneeName = assignee.displayName;
      patch.assigneeRole = assignee.role;
      patch.run = assignee.run || job.run;
    }
    if (scheduledForChanged) {
      changes.push(`Pop-up time ${fmtDateTime(job.scheduledFor)} → ${fmtDateTime(scheduledForIso)}`);
      patch.scheduledFor = scheduledForIso;
      patch.dispatchTime = scheduledForIso;
    }
    if (attendanceTimeChanged) {
      changes.push(`Attendance time ${fmtTime(job.attendanceTime)} → ${fmtTime(attendanceTimeIso)}`);
      patch.attendanceTime = attendanceTimeIso;
    }
    if (descriptionChanged) {
      changes.push("Description updated");
      patch.description = description.trim();
    }
    if (patrolsRequiredChanged) {
      changes.push(`Patrols required ${job.patrolsRequired || 0} → ${patrolsRequired}`);
      patch.patrolsRequired = Number(patrolsRequired);
    }
    // patrolWindowEnd depends on both the pop-up time and the duration, so
    // it's recomputed whenever either one changes — not just when duration
    // itself does — using whichever pop-up time is about to be saved.
    if (patrolDurationChanged || scheduledForChanged) {
      const newWindowEnd = new Date(new Date(scheduledForIso).getTime() + Number(patrolDurationHours) * 3600000).toISOString();
      if (patrolDurationChanged) changes.push(`Patrol duration ${job.patrolDurationHours || 0}h → ${patrolDurationHours}h`);
      patch.patrolDurationHours = Number(patrolDurationHours);
      patch.patrolWindowEnd = newWindowEnd;
    }
    if (!changes.length) return;
    setBusy(true);
    await logAction("Scheduled job edited", changes.join(" · "), patch);
    setBusy(false);
    showToast("Scheduled job updated.");
  }

  // Pops it immediately instead of waiting for promote-scheduled-jobs.js's
  // cron — same persist-then-notify ordering as reassign() above, so the
  // push can't land against a stale pre-dispatch snapshot.
  async function dispatchNow() {
    if (busy) return;
    setBusy(true);
    const nowIso = new Date().toISOString();
    await logAction("Dispatched", "Dispatched now, ahead of its scheduled pop-up time", { status: "dispatched", dispatchTime: nowIso });
    const result = await notifyJobDispatch({
      jobId: job.id,
      loginName: job.assigneeId,
      role: job.assigneeRole || "patrolman",
      title: `New job — ${job.jobNumber}`,
      body: `${job.siteName} — tap Acknowledge to confirm receipt.`,
    });
    if (!result.ok) {
      showToast(`Dispatched, but push notifications are down: ${result.error || "unknown error"}`, "error");
    } else if (result.total === 0) {
      showToast(`Dispatched, but that ${job.assigneeRole === "provider" ? "provider" : "patrolman"} hasn't turned on job alerts.`, "error");
    } else if (result.sent === 0) {
      showToast("Dispatched, but the push alert failed to deliver.", "error");
    } else {
      showToast("Dispatched now.");
    }
    setBusy(false);
  }

  async function confirmCancel() {
    if (busy) return;
    setBusy(true);
    const reason = cancelReason.trim() || "Cancelled before its scheduled dispatch time";
    await logAction("Cancelled", reason, {
      status: "cancelled", cancelReason: reason, cancelledAt: new Date().toISOString(),
      cancelledByLoginName: session.loginName, cancelledByName: session.displayName,
    });
    setBusy(false);
    setShowCancelForm(false);
    showToast("Scheduled job cancelled.");
  }

  return (
    <div style={{ maxWidth: 560 }}>
      <button onClick={onBack} style={backBtn}><ArrowLeft size={13} /> Back to board</button>
      <JobHeader job={job} />

      <div style={{ marginTop: 16, padding: 12, borderRadius: 8, border: "1px solid #0EA5E955", background: "#0EA5E918", fontSize: 12.5, color: "#0EA5E9", fontWeight: 600, display: "flex", alignItems: "center", gap: 7 }}>
        <Clock size={14} /> Not dispatched yet — pops up on the board and {assignee?.displayName || job.assigneeName || "the assigned patrolman"}'s dashboard at {fmtDateTime(job.scheduledFor)}
      </div>

      <div style={{ marginTop: 14, fontSize: 12.5, color: "var(--text-dim)" }}>
        {job.jobType && job.jobType !== "response" ? `${jobTypeLabel(job.jobType)} · ` : ""}{job.monitoringCo}{job.orderNo ? ` · Order No ${job.orderNo}` : ""}
      </div>

      <Field label="Description / instructions" style={{ marginTop: 14 }}>
        <UpperTextarea rows={3} value={description} onChange={setDescription} style={{ ...selectStyle, resize: "vertical", fontFamily: "var(--sans)" }} />
      </Field>

      <div style={{ display: "flex", gap: 12 }}>
        <Field label="Pop up at" style={{ flex: 1 }}>
          <input type="datetime-local" value={scheduledForInput} onChange={(e) => setScheduledForInput(e.target.value)} style={selectStyle} />
        </Field>
        <Field label="Attendance due at" style={{ flex: 1 }}>
          <input type="datetime-local" value={attendanceTimeInput} onChange={(e) => setAttendanceTimeInput(e.target.value)} style={selectStyle} />
        </Field>
      </div>

      {isRandomPatrol && (
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Patrols required" style={{ flex: 1 }}>
            <input type="number" min={1} value={patrolsRequired} onChange={(e) => setPatrolsRequired(Math.max(1, parseInt(e.target.value, 10) || 1))} style={selectStyle} />
          </Field>
          <Field label="Patrol duration (hours)" style={{ flex: 1 }}>
            <input type="number" min={1} value={patrolDurationHours} onChange={(e) => setPatrolDurationHours(Math.max(1, parseInt(e.target.value, 10) || 1))} style={selectStyle} />
          </Field>
        </div>
      )}

      <Field label="Assigned patrolman">
        <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} style={selectStyle}>
          <option value="">Select patrolman…</option>
          {patrolmenByRun.map((r) => <option key={r.loginName} value={r.loginName}>{r.run} · {r.displayName}{r.contactNumber ? ` · ${r.contactNumber}` : ""}</option>)}
          {providers.length > 0 && <optgroup label="Providers">{providers.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName}{p.contactNumber ? ` · ${p.contactNumber}` : ""}</option>)}</optgroup>}
        </select>
      </Field>

      <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
        <button onClick={saveChanges} disabled={!canSave || !hasChanges || busy} style={{ ...primaryBtn, opacity: canSave && hasChanges && !busy ? 1 : 0.4, cursor: canSave && hasChanges && !busy ? "pointer" : "not-allowed" }}>
          <CheckCircle2 size={14} /> Save changes
        </button>
        <button onClick={dispatchNow} disabled={busy} style={{ ...secondaryBtn, opacity: busy ? 0.6 : 1, cursor: busy ? "not-allowed" : "pointer" }}>
          <Send size={14} /> Dispatch now
        </button>
        <button onClick={() => setShowCancelForm((v) => !v)} disabled={busy} style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)66" }}>
          <Ban size={14} /> Cancel scheduled job
        </button>
      </div>

      {showCancelForm && (
        <div style={{ marginTop: 12, padding: 14, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
            <Ban size={14} /> Cancel this scheduled job — it never goes out to the patrolman
          </div>
          <UpperTextarea rows={2} value={cancelReason} onChange={setCancelReason} placeholder="e.g. No longer required — client cancelled the booking" style={{ ...selectStyle, resize: "vertical" }} />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button onClick={confirmCancel} disabled={busy} style={{ ...primaryBtn, background: "var(--breach)", opacity: busy ? 0.6 : 1, cursor: busy ? "not-allowed" : "pointer" }}>
              <Ban size={14} /> {busy ? "Cancelling…" : "Confirm cancel"}
            </button>
            <button onClick={() => setShowCancelForm(false)} disabled={busy} style={secondaryBtn}>Never mind</button>
          </div>
        </div>
      )}

      <ActivityLogSection log={job.activityLog} />
    </div>
  );
}

// Per-job chat between Control Room and the assigned patrolman — see
// jobChat.js. Polls only while this job's detail view is open (like
// photos), never in the background across the whole board. Read-only
// once the job is closed; an archived job's chat is already folded into
// the job record itself (see jobArchive.js) and passed in as
// `embeddedChat` — its live key is gone by then, so nothing to fetch or
// poll.
const JOB_CHAT_POLL_MS = 6000;

function JobChatPanel({ jobId, session, closed, embeddedChat }) {
  const [messages, setMessages] = useState(embeddedChat || []);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(!!embeddedChat);
  const showToast = useToast();
  const bodyRef = useRef(null);

  useEffect(() => {
    if (embeddedChat) return;
    let cancelled = false;
    async function load() {
      const chat = await fetchJobChat(jobId);
      if (!cancelled) { setMessages(chat); setLoaded(true); }
    }
    load();
    const interval = setInterval(load, JOB_CHAT_POLL_MS);
    return () => { cancelled = true; clearInterval(interval); };
  }, [jobId, embeddedChat]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [messages]);

  async function send() {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const updated = await sendJobChatMessage(jobId, trimmed);
      setMessages(updated);
      setText("");
    } catch (e) {
      showToast(e.message || "Couldn't send the message.", "error");
    }
    setBusy(false);
  }

  return (
    <div style={{ marginTop: 18, border: "1px solid var(--border)", borderRadius: 9, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "10px 12px", background: "var(--panel-alt)", borderBottom: "1px solid var(--border)", fontSize: 12.5, fontWeight: 700 }}>
        <MessageSquare size={14} color="var(--navy)" /> Job Chat
      </div>
      <div style={{ fontSize: 10.5, color: "var(--text-dim)", padding: "8px 12px 0" }}>
        Messages here become part of this job's permanent record.
      </div>
      <div ref={bodyRef} style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8, maxHeight: 280, overflowY: "auto" }}>
        {!loaded && <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Loading…</div>}
        {loaded && messages.length === 0 && <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No messages yet.</div>}
        {messages.map((m, i) => {
          const mine = m.fromLoginName === session.loginName;
          return (
            <div key={i} style={{ display: "flex", flexDirection: "column", maxWidth: "80%", alignSelf: mine ? "flex-end" : "flex-start", alignItems: mine ? "flex-end" : "flex-start" }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "var(--text-dim)", marginBottom: 2 }}>{mine ? "You" : m.fromName}</div>
              <div style={{
                padding: "7px 10px", borderRadius: 11, fontSize: 12.5, lineHeight: 1.45, color: "var(--text)",
                background: mine ? "var(--accent-dim)" : "var(--panel-alt)",
                ...(mine ? { borderBottomRightRadius: 3 } : { borderBottomLeftRadius: 3 }),
              }}>
                {m.text}
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-dim)", marginTop: 2 }}>{fmtDateTime(m.ts)}</div>
            </div>
          );
        })}
      </div>
      {closed ? (
        <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "9px 12px", fontSize: 11.5, color: "var(--text-dim)", borderTop: "1px solid var(--border)", background: "var(--panel)" }}>
          <Lock size={12} /> This job is closed — chat is read-only.
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid var(--border)" }}>
          <textarea
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            placeholder={session.role === "patrolman" ? "Message control room about this job…" : "Message the patrolman about this job…"}
            style={{ ...selectStyle, flex: 1, resize: "none" }}
          />
          <button onClick={send} disabled={!text.trim() || busy} style={{ ...primaryBtn, opacity: text.trim() && !busy ? 1 : 0.5, cursor: text.trim() && !busy ? "pointer" : "not-allowed" }}>
            <Send size={13} /> Send
          </button>
        </div>
      )}
    </div>
  );
}

function ActivityLogSection({ log }) {
  const [open, setOpen] = useState(false);
  if (!log || log.length === 0) return null;
  const entries = [...log].reverse();
  return (
    <div style={{ marginTop: 18 }}>
      <button onClick={() => setOpen((v) => !v)} style={{ ...secondaryBtn, fontSize: 12 }}>
        <FileText size={13} /> {open ? "Hide" : "Show"} activity log ({log.length})
      </button>
      {open && (
        <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, maxHeight: 260, overflowY: "auto", padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
          {entries.map((e, i) => (
            <div key={i} style={{ fontSize: 12, color: "var(--text-dim)" }}>
              <span style={{ color: "var(--text)", fontWeight: 600 }}>{fmtDateTime(e.ts)}</span> — <b style={{ color: "var(--text)" }}>{e.action}</b> by {e.actorName}
              {e.detail ? <div style={{ marginTop: 2 }}>{e.detail}</div> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function JobHeader({ job }) {
  return (
    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginTop: 14 }}>
      <div>
        <div style={{ fontFamily: "var(--mono)", fontSize: 19, fontWeight: 700 }}>Job# {job.jobNumber}</div>
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-dim)", marginTop: 2 }}>{job.siteName}</div>
        <a href={mapsUrl(job.address)} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12.5, color: "var(--info)", marginTop: 3, display: "inline-block", textDecoration: "none" }}>
          {job.address} ↗
        </a>
      </div>
      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
        <JobTypeBadge jobType={job.jobType} />
        <StatusBadge status={job.status} />
      </div>
    </div>
  );
}

const ADVICE_ROW_STYLE = "border:1px solid #999;padding:6px 10px;";
const ADVICE_LABEL_STYLE = `${ADVICE_ROW_STYLE}text-align:right;font-weight:bold;white-space:nowrap;vertical-align:top;width:110px;`;
const ADVICE_VALUE_STYLE = `${ADVICE_ROW_STYLE}text-align:left;vertical-align:top;`;

function adviceRow(label, value) {
  return `<tr><td style="${ADVICE_LABEL_STYLE}">${label}</td><td style="${ADVICE_VALUE_STYLE}">${value}</td></tr>`;
}

function buildAdviceEmail(job, companyName) {
  // A provider's company name never reaches the client — the point of
  // using one is that the response still reads as ours.
  const provider = job.assigneeRole === "provider"
    ? (companyName || "Ausgroup").toUpperCase() + " SECURITY"
    : [job.assigneeName, job.run].filter(Boolean).join(" — ") || "—";
  const status = job.status === "cancelled" ? "Cancelled" : "Complete";
  const times = `Dispatched ${fmtTime(job.dispatchTime)} On site ${fmtTime(job.onsiteTime)} Off site ${fmtTime(job.offsiteTime)} Advised ${fmtTime(new Date().toISOString())}`;
  const location = [job.siteName, job.address].filter(Boolean).join("<br>");
  const outcome = (job.reviewNotes || job.cancelReason || "").replace(/\n/g, "<br>");

  const revisionNote = (job.reopenCount || 0) > 0 ? `Revision ${job.reopenCount + 1} — supersedes advice sent earlier for this job` : null;

  const rows = [
    adviceRow("Advice From:", (companyName || "Ausgroup").toUpperCase() + " SECURITY"),
    ...(revisionNote ? [adviceRow("Revision:", revisionNote)] : []),
    adviceRow("Customer:", job.bureau || "—"),
    adviceRow("Monitoring:", job.monitoringCo || "—"),
    adviceRow("Job Ref:", job.jobNumber),
    adviceRow("Order No:", job.orderNo || "—"),
    adviceRow("Docket No:", job.docketNo || "—"),
    adviceRow("Received:", fmtDateTime(job.dispatchTime)),
    adviceRow("Location:", location),
    adviceRow("Request:", job.description || "—"),
    adviceRow("Status:", status),
    adviceRow("Outcome:", outcome || "—"),
    adviceRow("Provider:", provider),
    adviceRow("Times:", times),
  ].join("");

  const html = `<table style="border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#111;">${rows}</table>`;

  const textLines = [
    ["Advice From", (companyName || "Ausgroup").toUpperCase() + " SECURITY"],
    ...(revisionNote ? [["Revision", revisionNote]] : []),
    ["Customer", job.bureau || "—"],
    ["Monitoring", job.monitoringCo || "—"],
    ["Job Ref", job.jobNumber],
    ["Order No", job.orderNo || "—"],
    ["Docket No", job.docketNo || "—"],
    ["Received", fmtDateTime(job.dispatchTime)],
    ["Location", [job.siteName, job.address].filter(Boolean).join(", ")],
    ["Request", job.description || "—"],
    ["Status", status],
    ["Outcome", job.reviewNotes || job.cancelReason || "—"],
    ["Provider", provider],
    ["Times", times],
  ];
  const text = textLines.map(([k, v]) => `${k}: ${v}`).join("\n");

  return { html, text };
}

// Re-enabled now that both Vercel and Supabase are on Pro plans — exceeding
// the included allowance there bills extra instead of auto-pausing or
// dropping requests outright, which was the actual risk that led to this
// being disabled (see the Fast Origin Transfer / Supabase Storage quota
// incidents this flag was added for). The archive sweep also no longer
// silently stalls (see jobArchive.js), so Storage shouldn't grow unchecked
// the way it did before either.
const ATTACH_FULL_RES_PHOTOS = true;

// Used by the client advice email: attaches each photo at full resolution
// by pointing the server at its original in Supabase Storage (fetched and
// attached entirely server-side — see api/send-client-email.js) rather than
// sending the compressed preview already embedded in the attendance PDF.
// Photos taken before originalPath capture existed fall back to that
// preview. The internal backup email deliberately does NOT use this (see
// compressedPhotoAttachments below) — attaching full-res originals there
// was filling up the backup inbox's own mailbox storage.
function fullResPhotoAttachments(job) {
  return (job.photos || []).map((p, i) => {
    if (ATTACH_FULL_RES_PHOTOS && p.originalPath) {
      const ext = (p.originalPath.split(".").pop() || "jpg").toLowerCase();
      return { filename: `${job.jobNumber}-photo-${i + 1}.${ext}`, originalPath: p.originalPath };
    }
    return compressedPhotoAttachment(job, p, i);
  }).filter(Boolean);
}

function compressedPhotoAttachment(job, p, i) {
  const match = /^data:([^;]+);base64,(.*)$/.exec(p.dataUrl || "");
  if (!match) return null;
  const [, contentType, content] = match;
  const ext = contentType.split("/")[1] || "jpg";
  return { filename: `${job.jobNumber}-photo-${i + 1}.${ext}`, content, contentType };
}

// Internal attendance photo backup (JOB_BACKUP_RECIPIENTS) always gets the
// compressed 480px previews already on the job record, never the
// full-resolution originals — those are only for the client advice email
// above. Keeps the backup inbox's own mailbox storage from filling up.
function compressedPhotoAttachments(job) {
  return (job.photos || []).map((p, i) => compressedPhotoAttachment(job, p, i)).filter(Boolean);
}

// Fired the moment a job closes or cancels (confirmCancel, EmailModal's
// sendNow, and "Mark as sent/closed") so the backup email goes out right
// away instead of waiting for the 48h archive sweep. Best-effort — on any
// failure the archive sweep still catches it later (see
// backupAndDeletePhotos in api/_lib/jobArchive.js), so a network blip here
// never loses a photo, just delays its backup. That sweep is a server-side
// cron with no browser to build a PDF in, and uses the same compressed
// previews this does — only this client-triggered send (the common path)
// gets the full attendance PDF. `to` is deliberately never passed: the
// server fills in JOB_BACKUP_RECIPIENTS itself so that address never has to
// reach the browser.
async function sendPhotoBackupEmail(job, companyName, now, logoUrl, roster, patrolmen) {
  const attachments = compressedPhotoAttachments(job);
  if (!attachments.length) return { sent: false };
  const subject = `Attendance photo backup — ${job.jobNumber}${job.siteName ? ` — ${job.siteName}` : ""}${jobRevisionLabel(job)}`;
  let pdfAttachment = null;
  try {
    const pdfBase64 = await buildJobAttendancePdfBase64(job, companyName, now, logoUrl, roster, patrolmen);
    pdfAttachment = { filename: `${job.jobNumber}-attendance.pdf`, content: pdfBase64, contentType: "application/pdf" };
  } catch (e) {
    // Best-effort — a failed PDF build shouldn't block the photo backup itself.
  }
  const text = [
    `Job ${job.jobNumber} — ${job.siteName || "—"}`,
    (job.reopenCount || 0) > 0 ? `This supersedes an earlier backup email for the same job — reopened and corrected since then.` : null,
    `Address: ${job.address || "—"}`,
    `Status: ${job.status === "cancelled" ? "Cancelled" : "Closed"}`,
    `Patrolman: ${job.assigneeName || "—"}`,
    `Dispatched: ${fmtDateTime(job.dispatchTime)}`,
    `Onsite: ${fmtDateTime(job.onsiteTime)}`,
    `Offsite: ${fmtDateTime(job.offsiteTime)}`,
    `Outcome: ${job.reviewNotes || job.cancelReason || "—"}`,
    ``,
    `${attachments.length} attendance photo${attachments.length !== 1 ? "s" : ""} attached${pdfAttachment ? ", plus the attendance report PDF." : "."}`,
  ].filter((l) => l !== null).join("\n");
  try {
    const res = await fetch("/api/send-client-email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-App-Secret": import.meta.env.VITE_APP_MAIL_SECRET || "" },
      body: JSON.stringify({ internalBackup: true, subject, text, attachments: [...(pdfAttachment ? [pdfAttachment] : []), ...attachments] }),
    });
    return { sent: res.ok };
  } catch (e) {
    return { sent: false };
  }
}

function patrolPhotoAttachments(job, patrolIndex, photos) {
  return photos
    .map((p, i) => {
      const match = /^data:([^;]+);base64,(.*)$/.exec(p.dataUrl || "");
      if (!match) return null;
      const [, contentType, content] = match;
      const ext = contentType.split("/")[1] || "jpg";
      return { filename: `${job.jobNumber}-patrol${patrolIndex}-photo-${i + 1}.${ext}`, content, contentType };
    })
    .filter(Boolean);
}

// Fired the instant a single random-patrol pass is submitted (see
// submit() in JobDetailPatrolman) — unlike a normal job, where the backup
// email only goes out later when Control Room reviews/emails/cancels, a
// Random Patrol job can span many hours and many separate site visits, so
// each pass gets its own backup email right away: distinguishable by
// patrol number in the subject, so "which visit was this" is never a
// mystery the way a single end-of-job email made it (see this job type's
// own history for why that mattered). Best-effort — a failed send here
// never blocks the patrolman's submission; the per-patrol photos stay on
// file (ops:jobphotos:<jobId>:p<n>) for the daily archive sweep's own
// orphan-backfill to pick up and retry later (see jobArchive.js).
async function sendPatrolBackupEmail(job, patrolEntry, photos, companyName, now, logoUrl, roster, patrolmen) {
  const required = job.patrolsRequired || 0;
  const attachments = patrolPhotoAttachments(job, patrolEntry.index, photos);
  const subject = `Random patrol ${patrolEntry.index} of ${required} — Job #${job.jobNumber}${job.siteName ? ` — ${job.siteName}` : ""}`;
  let pdfAttachment = null;
  try {
    // A synthetic job-shaped object scoped to just this one pass — reuses
    // the normal attendance PDF builder (which expects one onsite/offsite/
    // outcome/photos set) without it needing to know Random Patrol jobs
    // now hold many of those.
    const patrolPdfJob = {
      ...job,
      onsiteTime: patrolEntry.onsiteTime,
      offsiteTime: patrolEntry.offsiteTime,
      onsiteLocation: patrolEntry.onsiteLocation,
      onsiteLocationName: patrolEntry.onsiteLocationName,
      offsiteLocation: patrolEntry.offsiteLocation,
      offsiteLocationName: patrolEntry.offsiteLocationName,
      outcomeNotes: patrolEntry.outcomeNotes,
      docketNo: patrolEntry.docketNo,
      photos,
    };
    const pdfBase64 = await buildJobAttendancePdfBase64(patrolPdfJob, companyName, now, logoUrl, roster, patrolmen);
    pdfAttachment = { filename: `${job.jobNumber}-patrol${patrolEntry.index}-attendance.pdf`, content: pdfBase64, contentType: "application/pdf" };
  } catch (e) {
    // Best-effort — a failed PDF build shouldn't block the photo backup itself.
  }
  const text = [
    `Job ${job.jobNumber} — ${job.siteName || "—"}`,
    `Random patrol ${patrolEntry.index} of ${required}`,
    `Address: ${job.address || "—"}`,
    `Patrolman: ${job.assigneeName || "—"}`,
    `Onsite: ${fmtDateTime(patrolEntry.onsiteTime)}`,
    `Offsite: ${fmtDateTime(patrolEntry.offsiteTime)}`,
    `Outcome: ${patrolEntry.outcomeNotes || "—"}`,
    patrolEntry.docketNo ? `Docket No: ${patrolEntry.docketNo}` : null,
    ``,
    attachments.length > 0
      ? `${attachments.length} attendance photo${attachments.length !== 1 ? "s" : ""} attached${pdfAttachment ? ", plus the attendance report PDF." : "."}`
      : (pdfAttachment ? "Attendance report PDF attached." : "No photos were attached to this patrol."),
  ].filter((l) => l !== null).join("\n");
  try {
    const res = await fetch("/api/send-client-email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-App-Secret": import.meta.env.VITE_APP_MAIL_SECRET || "" },
      body: JSON.stringify({ internalBackup: true, subject, text, attachments: [...(pdfAttachment ? [pdfAttachment] : []), ...attachments] }),
    });
    return { sent: res.ok };
  } catch (e) {
    return { sent: false };
  }
}

// Fired the moment someone picks "+ New Client" while adding a new site
// (see ComboSelect) — not deferred until the site is actually saved, so
// whoever maintains the Monitoring/Bureau list hears about it right away
// even if the form gets abandoned before saving. Best-effort, same as the
// other internal alert emails in this app: a failed send never blocks
// site creation, it just means this one follow-up got missed.
async function notifyNewClient(field, name, siteName) {
  const subject = `New Client needs follow-up — ${field}: "${name}"`;
  const text = [
    `A new ${field.toLowerCase()} — "${name}" — was entered while creating a site${siteName ? ` ("${siteName}")` : ""}, but it isn't in the ${field} list yet.`,
    ``,
    `Add it from Manager > Monitoring & Bureau so it shows up in the dropdown next time.`,
  ].join("\n");
  try {
    await fetch("/api/send-client-email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-App-Secret": import.meta.env.VITE_APP_MAIL_SECRET || "" },
      body: JSON.stringify({ internalAlert: true, subject, text }),
    });
  } catch (e) { /* best-effort — the name is already on the site either way */ }
}

function loadImageSize(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 480, height: img.naturalHeight || 360 });
    img.onerror = () => resolve({ width: 480, height: 360 });
    img.src = dataUrl;
  });
}

// Shared branding for every PDF this app generates for download — the
// uploaded company logo (see LogoUploader) top-right on the first page,
// and Ausgroup's licensing details at the bottom of every page.
const PDF_FOOTER_TEXT = "Ausgroup Security Services   ·   Master Licence No. 000103153   ·   admin@ausgroupsec.com.au   ·   1300 988 993";

async function addPdfLogo(doc, logoUrl, marginX, maxH = 34, topY = 16) {
  if (!logoUrl) return;
  try {
    const size = await loadImageSize(logoUrl);
    const w = maxH * (size.width / size.height);
    const pageW = doc.internal.pageSize.getWidth();
    doc.addImage(logoUrl, "PNG", pageW - marginX - w, topY, w, maxH);
  } catch (e) {
    // Was silently skipped with no trace — logged now so a report missing
    // its logo is diagnosable from the browser console instead of a guess.
    console.error("addPdfLogo: couldn't embed the company logo in this PDF:", e);
  }
}

function stampPdfFooter(doc) {
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setDrawColor(220);
    doc.line(40, pageH - 34, pageW - 40, pageH - 34);
    doc.setFontSize(8);
    doc.setTextColor(130);
    doc.text(PDF_FOOTER_TEXT, pageW / 2, pageH - 20, { align: "center" });
  }
}

async function buildJobAttendancePdfDoc(job, companyName, now, logoUrl, roster, patrolmen, { redactProvider = false } = {}) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 40;
  let y = 44;

  await addPdfLogo(doc, logoUrl, marginX, 50);

  const name = companyName || "Ausgroup";
  doc.setFontSize(14);
  doc.setTextColor(20);
  doc.text(`${name} Security — Alarm Response Attendance Report`, marginX, y);
  y += 18;
  doc.setFontSize(9);
  doc.setTextColor(110);
  doc.text(`Generated ${fmtDateTime(new Date().toISOString())}`, marginX, y);
  y += 22;

  const t = jobTiming(job, now || new Date());
  const { run: resolvedRun, patrolmanName: resolvedPatrolman, securityLicenceNumber: rosterLicence } = resolveJobRoster(job, roster);
  // The roster entry for this shift carries the licence number when one's
  // been recorded there; otherwise fall back to whatever's on the
  // assignee's own account (e.g. an ad hoc dispatch with no roster entry
  // that day).
  const licenceNumber = rosterLicence || patrolmen?.find((p) => p.loginName === job.assigneeId)?.securityLicenceNumber || "";
  // Same reasoning as buildAdviceEmail's own redaction — a provider's
  // company name never reaches the client, only this (internal) copy.
  const attendedBy = redactProvider && job.assigneeRole === "provider"
    ? (companyName || "Ausgroup").toUpperCase() + " SECURITY"
    : [resolvedPatrolman, resolvedRun].filter(Boolean).join(" — ") || "—";
  const fields = [
    ["Job Ref", job.jobNumber],
    ["Site", job.siteName],
    ["Address", job.address || "—"],
    ["Customer", job.bureau || "—"],
    ["Monitoring company", job.monitoringCo || "—"],
    ["Order No", job.orderNo || "—"],
    ["Docket No", job.docketNo || "—"],
    [descriptionFieldLabel(job, { short: true }), job.description || "—"],
    ["Status", STATUS_META[job.status]?.label || job.status],
    ["Attending patrolman", attendedBy],
    ["Security licence no.", licenceNumber || "—"],
    ["Dispatched", fmtDateTime(job.dispatchTime)],
    ["Acknowledged", job.acknowledgedAt ? fmtDateTime(job.acknowledgedAt) : "—"],
    ["Onsite", job.onsiteTime ? fmtDateTime(job.onsiteTime) : "—"],
    ["Offsite", job.offsiteTime ? fmtDateTime(job.offsiteTime) : "—"],
    ["Job type", jobTypeLabel(job.jobType)],
    ["Response time", job.onsiteTime && isResponseJob(job) ? `${t.elapsed}m (SLA ${t.slaMin}m)` : "—"],
    ["Outcome / notes", job.reviewNotes || job.outcomeNotes || job.cancelReason || "—"],
  ];

  doc.setFontSize(10);
  fields.forEach(([label, value]) => {
    doc.setTextColor(110);
    doc.text(`${label}:`, marginX, y);
    doc.setTextColor(20);
    const lines = doc.splitTextToSize(String(value), pageW - marginX * 2 - 130);
    doc.text(lines, marginX + 130, y);
    y += Math.max(14, lines.length * 12) + 4;
    if (y > pageH - 60) { doc.addPage(); y = 44; }
  });

  const locationEntries = [
    job.onsiteLocation ? { label: "Onsite", loc: job.onsiteLocation, name: job.onsiteLocationName } : null,
    job.offsiteLocation ? { label: "Offsite", loc: job.offsiteLocation, name: job.offsiteLocationName } : null,
  ].filter(Boolean);

  if (locationEntries.length) {
    y += 12;
    if (y > pageH - 200) { doc.addPage(); y = 44; }
    doc.setFontSize(12);
    doc.setTextColor(20);
    doc.text("Patrolman location", marginX, y);
    y += 16;

    const mapMaps = await Promise.all(locationEntries.map((e) => fetchStaticMap(e.loc.lat, e.loc.lon)));
    // api/static-map.js returns a single 256x256 OSM tile — keep it square.
    const mapW = 150;
    const mapH = 150;
    const colGap = 30;
    if (y + mapH + 40 > pageH - 40) { doc.addPage(); y = 44; }

    doc.setFontSize(9);
    const captions = locationEntries.map((e) => doc.splitTextToSize(`${e.label} — ${e.name || formatLocation(e.loc)}`, mapW));
    const captionLines = Math.max(...captions.map((c) => c.length));

    let x = marginX;
    locationEntries.forEach((e, i) => {
      const dataUrl = mapMaps[i];
      if (dataUrl) {
        try { doc.addImage(dataUrl, "PNG", x, y, mapW, mapH); } catch (err) { /* skip if the fetched image is malformed */ }
      }
      doc.setFontSize(9);
      doc.setTextColor(110);
      doc.text(captions[i], x, y + mapH + 12);
      x += mapW + colGap;
    });
    y += mapH + 16 + captionLines * 11;
  }

  if (job.photos?.length) {
    y += 12;
    if (y > pageH - 200) { doc.addPage(); y = 44; }
    doc.setFontSize(12);
    doc.setTextColor(20);
    doc.text(`Attendance photos (${job.photos.length})`, marginX, y);
    y += 16;

    const imgW = 220;
    for (let i = 0; i < job.photos.length; i++) {
      const p = job.photos[i];
      const size = await loadImageSize(p.dataUrl);
      const imgH = imgW * (size.height / size.width);
      if (y + imgH + 26 > pageH - 40) { doc.addPage(); y = 44; }
      doc.addImage(p.dataUrl, "JPEG", marginX, y, imgW, imgH);
      doc.setFontSize(9);
      doc.setTextColor(110);
      const caption = `Photo ${i + 1} — ${p.ts ? fmtDateTime(p.ts) : "time unknown"}${p.location ? ` — ${p.locationName || formatLocation(p.location)}` : ""}`;
      doc.text(caption, marginX, y + imgH + 14);
      y += imgH + 28;
    }
  }

  stampPdfFooter(doc);
  return doc;
}

async function downloadJobAttendancePdf(job, companyName, now, logoUrl, roster, patrolmen) {
  // Control Room's own copy — never redacted, same as the internal photo
  // backup below.
  const doc = await buildJobAttendancePdfDoc(job, companyName, now, logoUrl, roster, patrolmen);
  doc.save(`${job.jobNumber}-attendance.pdf`);
}

// Same report, as a base64 attachment for the client email instead of a
// browser download — the dataurlstring form jsPDF returns is prefixed with
// "data:application/pdf;filename=...;base64," so only the trailing part is
// the actual attachment content.
async function buildJobAttendancePdfBase64(job, companyName, now, logoUrl, roster, patrolmen, opts) {
  const doc = await buildJobAttendancePdfDoc(job, companyName, now, logoUrl, roster, patrolmen, opts);
  const dataUrl = doc.output("datauristring");
  const match = /;base64,(.*)$/.exec(dataUrl);
  if (!match) throw new Error("Couldn't build the attendance PDF.");
  return match[1];
}

function EmailModal({ job, companyName, now, roster, patrolmen, logoUrl, onClose, onSent }) {
  const [clientEmail, setClientEmail] = useState(job.clientEmail || job.monitoringEmail || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Flips the instant the real client email succeeds, before confirmSent
  // even runs — disables "Send email now" for the rest of this modal's
  // life so a confused retry after a "couldn't mark this job as sent"
  // error can't fire a second, genuinely duplicate email to the client.
  const [alreadySent, setAlreadySent] = useState(false);
  const showToast = useToast();

  const subject = `Alarm Response Advice — Job Ref ${job.jobNumber} — ${job.siteName}${jobRevisionLabel(job)}`;
  const { html, text } = buildAdviceEmail(job, companyName);
  const emailLooksValid = /\S+@\S+\.\S+/.test(clientEmail.trim());

  // Retries onSent (which marks this job "emailed" — see its own comment
  // where it's wired up) a few times before giving up, since by the point
  // this is called the real email may already be out the door and a
  // silent failure here is what used to let the modal close anyway,
  // leaving the job looking untouched the next time anyone opened it —
  // and from there, a second, genuinely duplicate send to the client.
  async function confirmSent(payload) {
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        await onSent(payload);
        return true;
      } catch (e) {
        lastErr = e;
      }
    }
    setError(
      payload.emailSentByApp
        ? `The email was already sent to the client — only marking this job as sent failed (${lastErr?.message || "unknown error"}). Do NOT send it again. Close this, refresh the board, and mark it sent manually if it's still showing as unsent.`
        : `Couldn't mark this job as sent (${lastErr?.message || "unknown error"}) — try again.`
    );
    return false;
  }

  async function sendNow() {
    // Belt-and-suspenders alongside the button's own `disabled={busy}` —
    // that only takes effect once React actually re-renders, which a fast
    // double-click/double-tap can beat (same race NewJobForm's dispatch()
    // already guards against for the exact same reason). Without this,
    // two near-simultaneous calls both run past setBusy(true) before
    // either disables anything, and both genuinely send the client email.
    if (busy || alreadySent) return;
    setError("");
    setBusy(true);
    try {
      const pdfBase64 = await buildJobAttendancePdfBase64(job, companyName, now, logoUrl, roster, patrolmen, { redactProvider: true });
      const attachments = [
        { filename: `${job.jobNumber}-attendance.pdf`, content: pdfBase64, contentType: "application/pdf" },
        ...fullResPhotoAttachments(job),
      ];
      const res = await fetch("/api/send-client-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-App-Secret": import.meta.env.VITE_APP_MAIL_SECRET || "" },
        body: JSON.stringify({ to: clientEmail.trim(), subject, text, html, attachments }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Send failed (${res.status})`);
      showToast("Email sent to client.");
      setAlreadySent(true);
      const backup = await sendPhotoBackupEmail(job, companyName, now, logoUrl, roster, patrolmen);
      const marked = await confirmSent({ clientEmail: clientEmail.trim(), emailSentByApp: true, photosBackedUp: backup.sent });
      if (marked) onClose();
    } catch (e) {
      setError(e.message || "Couldn't send — try again, or copy the text and send it yourself.");
    }
    setBusy(false);
  }

  // The client email is skipped here, but the internal backup isn't — this
  // is exactly the path that used to leave photos with no email at all.
  async function markSentWithoutEmail() {
    if (busy || alreadySent) return; // see sendNow's own comment
    setError("");
    setBusy(true);
    const backup = await sendPhotoBackupEmail(job, companyName, now, logoUrl, roster, patrolmen);
    const marked = await confirmSent({ clientEmail: clientEmail.trim(), emailSentByApp: false, photosBackedUp: backup.sent });
    setBusy(false);
    if (marked) onClose();
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 560, maxWidth: "90%", padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <SectionTitle icon={Mail} title="Client email" small />
          <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>
        <Field label="Client email">
          <input type="email" value={clientEmail} onChange={(e) => setClientEmail(e.target.value)} placeholder="e.g. monitoring@client.com" style={selectStyle} />
        </Field>
        <div
          style={{ background: "#fff", padding: 12, borderRadius: 7, maxHeight: 260, overflow: "auto", border: "1px solid var(--border)" }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 8 }}>
          <FileText size={12} style={{ verticalAlign: -1, marginRight: 4 }} />
          A full attendance report (PDF) will be attached.
        </div>
        {job.photos?.length > 0 && (
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>
            <Camera size={12} style={{ verticalAlign: -1, marginRight: 4 }} />
            {job.photos.length} {ATTACH_FULL_RES_PHOTOS ? "full-resolution " : ""}attendance photo{job.photos.length !== 1 ? "s" : ""} will be attached.
          </div>
        )}
        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}
        {alreadySent && (
          <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 8 }}>
            Email already sent to the client — close this and refresh the board rather than sending again.
          </div>
        )}
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button onClick={() => navigator.clipboard?.writeText(text)} style={secondaryBtn}><Copy size={13} /> Copy</button>
          <button onClick={markSentWithoutEmail} disabled={busy || alreadySent} style={{ ...secondaryBtn, opacity: busy || alreadySent ? 0.6 : 1, cursor: busy || alreadySent ? "not-allowed" : "pointer" }}>
            <CheckCircle2 size={13} /> {busy ? "Working…" : "Mark as sent / closed"}
          </button>
          <button
            onClick={sendNow}
            disabled={busy || !emailLooksValid || alreadySent}
            style={{ ...primaryBtn, flex: 1, justifyContent: "center", opacity: busy || !emailLooksValid || alreadySent ? 0.5 : 1, cursor: busy || !emailLooksValid || alreadySent ? "not-allowed" : "pointer" }}
          >
            <Send size={13} /> {alreadySent ? "Already sent" : busy ? "Sending…" : "Send email now"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------- Logs ---------------------- */

function Logs({ jobs, now, role, companyName, logoUrl, roster, responseRate, bureauRates, monitoringRates }) {
  const [subTab, setSubTab] = useState("overview");
  const showReports = role === "manager";

  // LogsOverview and Reports each pull in their own slice of the archive
  // below (a fixed recent window, and whatever date range is picked,
  // respectively) rather than one shared "fetch everything" here — see
  // jobArchive.js for why that's no longer how archived jobs are read.
  if (!showReports) return <LogsOverview jobs={jobs} now={now} />;

  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: 20, borderBottom: "1px solid var(--border)" }}>
        {[
          { id: "overview", label: "Overview", icon: BarChart3 },
          { id: "reports", label: "Reports", icon: FileText },
        ].map((t) => (
          <button
            key={t.id}
            onClick={() => setSubTab(t.id)}
            style={{
              display: "flex", alignItems: "center", gap: 6, padding: "9px 14px", border: "none", borderBottom: `2px solid ${subTab === t.id ? "var(--accent)" : "transparent"}`,
              background: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 600, color: subTab === t.id ? "var(--accent)" : "var(--text-dim)",
            }}
          >
            <t.icon size={14} /> {t.label}
          </button>
        ))}
      </div>
      {subTab === "overview" && <LogsOverview jobs={jobs} now={now} />}
      {subTab === "reports" && <Reports jobs={jobs} companyName={companyName} logoUrl={logoUrl} roster={roster} responseRate={responseRate} bureauRates={bureauRates} monitoringRates={monitoringRates} />}
    </div>
  );
}

const LOGS_OVERVIEW_WINDOW_DAYS = 30;

function LogsOverview({ jobs, now }) {
  // Fixed recent window from the archive, merged with whatever's still on
  // the live board — an unbounded "since forever" fetch is exactly what
  // made ops:jobs (and then the archive itself) risk Vercel's response
  // size cap; see jobArchive.js.
  const [archived, setArchived] = useState([]);
  useEffect(() => {
    const to = new Date(now).toISOString().slice(0, 10);
    const from = new Date(now - LOGS_OVERVIEW_WINDOW_DAYS * 24 * 3600000).toISOString().slice(0, 10);
    fetchArchivedJobsInRange(from, to).then(setArchived);
  }, [now]);
  const jobsInWindow = useMemo(() => [...jobs, ...archived], [jobs, archived]);
  const attended = jobsInWindow.filter((j) => j.onsiteTime);
  // Response time / SLA breaches only mean anything for Response jobs —
  // Key pickup/drop-off and Random Patrol have no SLA, so they're left out
  // of these two stats entirely rather than skewing them with meaningless
  // numbers.
  const respAttended = attended.filter(isResponseJob);
  const avgResp = respAttended.length ? Math.round(respAttended.reduce((s, j) => s + jobTiming(j, now).elapsed, 0) / respAttended.length) : 0;
  const cancelled = jobsInWindow.filter((j) => j.status === "cancelled");
  const breaches = jobsInWindow.filter((j) => isResponseJob(j) && j.status !== "cancelled" && (j.onsiteTime ? jobTiming(j, now).elapsed > jobTiming(j, now).slaMin : jobTiming(j, now).level === "breach")).length;

  const byCompany = {};
  jobsInWindow.forEach((j) => {
    const key = j.bureau || "—";
    byCompany[key] = byCompany[key] || { count: 0, respSum: 0, respN: 0, cancelled: 0 };
    byCompany[key].count++;
    if (j.status === "cancelled") byCompany[key].cancelled++;
    if (j.onsiteTime && isResponseJob(j)) { byCompany[key].respSum += jobTiming(j, now).elapsed; byCompany[key].respN++; }
  });

  return (
    <div>
      <SectionTitle icon={BarChart3} title="Shift log & analysis" />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 14 }}>
        Covers the live board plus the last {LOGS_OVERVIEW_WINDOW_DAYS} days of closed-out history — see Reports for any other date range.
      </div>
      <div style={{ display: "flex", gap: 12, marginBottom: 22, flexWrap: "wrap" }}>
        <Stat label="Jobs dispatched" value={jobsInWindow.length} />
        <Stat label="Attended" value={attended.length} />
        <Stat label="Avg. response time" value={`${avgResp}m`} />
        <Stat label="SLA breaches" value={breaches} accent={breaches > 0 ? "var(--breach)" : "var(--ok)"} />
        <Stat label="Cancelled / stood down" value={cancelled.length} />
      </div>
      <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>By bureau</div>
      <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
        {Object.entries(byCompany).sort((a, b) => b[1].count - a[1].count).map(([name, d], i) => (
          <div key={name} style={{ display: "flex", justifyContent: "space-between", padding: "10px 14px", fontSize: 12.5, borderTop: i ? "1px solid var(--border)" : "none", background: "var(--panel)" }}>
            <span>{name}</span>
            <span style={{ color: "var(--text-dim)", fontFamily: "var(--mono)" }}>{d.count} job{d.count !== 1 ? "s" : ""} · avg {d.respN ? Math.round(d.respSum / d.respN) : "—"}m{d.cancelled ? ` · ${d.cancelled} cancelled` : ""}</span>
          </div>
        ))}
        {Object.keys(byCompany).length === 0 && <div style={{ padding: 20, textAlign: "center", color: "var(--text-dim)", fontSize: 12.5 }}>No jobs logged yet.</div>}
      </div>

      {cancelled.length > 0 && (
        <>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", margin: "22px 0 8px" }}>Cancelled / stood down</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {cancelled.sort((a, b) => new Date(b.cancelledAt || b.dispatchTime) - new Date(a.cancelledAt || a.dispatchTime)).map((j) => (
              <div key={j.id} style={{ padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                  <span><b>{j.jobNumber}</b> — {j.siteName}</span>
                  <span style={{ color: "var(--text-dim)", fontFamily: "var(--mono)" }}>{fmtDateTime(j.cancelledAt)}</span>
                </div>
                {j.cancelReason && <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>{j.cancelReason}</div>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Reports({ jobs, companyName, logoUrl, roster, responseRate, bureauRates, monitoringRates }) {
  const rateConfig = { defaultRate: responseRate, bureauRates, monitoringRates };
  const [reportType, setReportType] = useState("brief");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [timeFrom, setTimeFrom] = useState("");
  const [timeTo, setTimeTo] = useState("");
  const [tableSearch, setTableSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [archived, setArchived] = useState([]);
  const [archivedMatches, setArchivedMatches] = useState([]);
  const showToast = useToast();

  // Only reaches into the archive once a "from" date bounds it below —
  // otherwise this would be the same unbounded "everything ever" fetch
  // that made ops:jobs (and then the archive itself) risk Vercel's
  // response size cap; see jobArchive.js. With no filter at all, a
  // report covers just what's still on the live board.
  useEffect(() => {
    if (!dateFrom) { setArchived([]); return; }
    fetchArchivedJobsInRange(dateFrom, dateTo || todayISO()).then(setArchived);
  }, [dateFrom, dateTo]);

  // Supplements the date-range fetch above with a server-side job-number/
  // site-name search once a search term is typed in — see
  // fetchArchivedJobsInRange's own comment for why: the date-range fetch
  // alone caps at 300 rows ordered by last-touched, so a site attended
  // many times over a wide date range can have its older visits silently
  // cut off before this screen's own search ever gets to filter them.
  // Debounced the same way the Dispatch board's own archive search is.
  useEffect(() => {
    if (!dateFrom || !tableSearch.trim()) { setArchivedMatches([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      fetchArchivedJobsInRange(dateFrom, dateTo || todayISO(), tableSearch).then((result) => {
        if (!cancelled) setArchivedMatches(result);
      });
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
  }, [dateFrom, dateTo, tableSearch]);

  const allJobs = useMemo(() => {
    const merged = new Map();
    [...jobs, ...archived, ...archivedMatches].forEach((j) => { if (j && j.id) merged.set(j.id, j); });
    return [...merged.values()];
  }, [jobs, archived, archivedMatches]);

  // "From"/"To" date+time combine into one continuous window — (dateFrom
  // at timeFrom) through (dateTo at timeTo) — rather than treating the
  // time fields as a time-of-day band re-applied independently on every
  // day in the range (which read as "the filter is broken" once a date
  // range spanned more than a day: a 06:00–06:59 time filter would only
  // ever match that one hour on each individual day, not the week the
  // date range implied). Parsed as local wall-clock time, same zone the
  // times/dates are displayed in elsewhere in this report.
  const startBound = dateFrom ? new Date(`${dateFrom}T${timeFrom || "00:00"}:00`) : null;
  const endBound = dateTo ? new Date(`${dateTo}T${timeTo || "23:59"}:59.999`) : null;

  const filtered = allJobs
    .filter((j) => {
      const dt = new Date(j.dispatchTime);
      if (startBound && dt < startBound) return false;
      if (endBound && dt > endBound) return false;
      return true;
    })
    .sort((a, b) => new Date(a.dispatchTime) - new Date(b.dispatchTime));

  const columns = reportType === "brief" ? REPORT_COLUMNS_BRIEF : REPORT_COLUMNS_DETAILED;
  const dateRangeRows = filtered.map((j) => reportRow(j, reportType, undefined, roster));
  // Manager-only — appended here rather than in reportRow/REPORT_COLUMNS
  // themselves, since those are shared with the automated daily email
  // report (api/_lib/buildReport.js), which this deliberately stays out
  // of. See jobCharge's own comment in reportUtils.js for the rate card.
  const chargeColumns = [...columns, "Charged"];
  const dateRangeChargeRows = dateRangeRows.map((r, i) => [...r, formatCharge(jobCharge(filtered[i], rateConfig))]);

  // The same search box as the Dispatch board's own (job #, date, time,
  // site, run, patrolman, operator, status, charge, ...) — narrows what
  // the report actually *is*, including the PDF/preview, not just what's
  // shown on screen. Searching "Northgate" and downloading gets a report
  // containing only Northgate's jobs, with its own summary/totals to
  // match — not the full date range's totals next to a filtered table.
  const q = tableSearch.trim().toLowerCase();
  const matchedIdx = q
    ? dateRangeChargeRows.reduce((acc, r, i) => { if (r.some((cell) => String(cell ?? "").toLowerCase().includes(q))) acc.push(i); return acc; }, [])
    : filtered.map((_, i) => i);
  const filteredJobs = matchedIdx.map((i) => filtered[i]);
  const chargeRows = matchedIdx.map((i) => dateRangeChargeRows[i]);
  const rows = matchedIdx.map((i) => dateRangeRows[i]);
  const displayRows = chargeRows;

  const summary = patrolmanRunSummary(filteredJobs, roster);
  const providers = providerSummary(filteredJobs);
  const operators = operatorSummary(filteredJobs);
  const cancelledCount = cancelledJobCount(filteredJobs);
  const typeCounts = jobTypeCounts(filteredJobs);
  const totalResponses = summary.reduce((sum, s) => sum + s.count, 0);
  const totalSummaryCancelled = summary.reduce((sum, s) => sum + (s.cancelled || 0), 0);
  const totalByType = typeCounts.reduce((sum, t) => sum + t.count, 0);
  const totalCharged = filteredJobs.reduce((sum, j) => sum + (jobCharge(j, rateConfig) || 0), 0);
  const hasFilter = dateFrom || dateTo || timeFrom || timeTo || tableSearch;

  function clearFilters() { setDateFrom(""); setDateTo(""); setTimeFrom(""); setTimeTo(""); setTableSearch(""); }

  async function buildReportDoc() {
    const [{ jsPDF }, autoTableModule] = await Promise.all([import("jspdf"), import("jspdf-autotable")]);
    const autoTable = autoTableModule.default;
    const summaryTableOpts = {
      styles: { fontSize: 8, cellPadding: 4 },
      headStyles: { fillColor: [255, 176, 32], textColor: [20, 20, 20] },
      footStyles: { fillColor: [235, 235, 235], textColor: [20, 20, 20], fontStyle: "bold" },
      tableWidth: 300,
      margin: { bottom: 50 },
    };
    const doc = new jsPDF({ orientation: reportType === "detailed" ? "landscape" : "portrait", unit: "pt" });
    await addPdfLogo(doc, logoUrl, 40, 50);
    const name = companyName || "Ausgroup";
    doc.setFontSize(14);
    doc.text(`${name} Alarm Response Dispatch — ${reportType === "brief" ? "Brief" : "Detailed"} Report`, 40, 40);
    doc.setFontSize(9);
    doc.setTextColor(90);
    doc.text(`Date range: ${dateFrom || "any"} to ${dateTo || "any"}${timeFrom || timeTo ? `  ·  Time: ${timeFrom || "any"} to ${timeTo || "any"}` : ""}${tableSearch.trim() ? `  ·  Filtered by "${tableSearch.trim()}"` : ""}`, 40, 58);
    doc.text(`Generated ${fmtDateTime(new Date().toISOString())}`, 40, 72);
    doc.text(`${rows.length} job(s) — ${cancelledCount} cancelled`, 40, 86);
    doc.text(`Total charged: $${totalCharged.toFixed(2)}`, 40, 100);
    autoTable(doc, {
      startY: 114,
      head: [chargeColumns],
      body: chargeRows,
      styles: { fontSize: 8, cellPadding: 4, overflow: "linebreak" },
      headStyles: { fillColor: [255, 176, 32], textColor: [20, 20, 20] },
      columnStyles: reportType === "detailed" ? { 12: { cellWidth: 160 }, 13: { cellWidth: 160 } } : undefined,
      margin: { bottom: 50 },
    });

    const typeStartY = (doc.lastAutoTable?.finalY || 114) + 26;
    doc.setFontSize(11);
    doc.setTextColor(20);
    doc.text("Job type breakdown", 40, typeStartY);
    autoTable(doc, {
      startY: typeStartY + 8,
      head: [["Job type", "Count"]],
      body: typeCounts.map((t) => [t.label, String(t.count)]),
      foot: [["Total", String(totalByType)]],
      ...summaryTableOpts,
    });

    const summaryStartY = (doc.lastAutoTable?.finalY || typeStartY) + 26;
    doc.setFontSize(11);
    doc.setTextColor(20);
    doc.text("Patrolman job summary", 40, summaryStartY);
    autoTable(doc, {
      startY: summaryStartY + 8,
      head: [["Patrolman", "Run", "Cancelled", "Jobs"]],
      body: summary.map((s) => [s.patrolman, s.run, String(s.cancelled || 0), String(s.count)]),
      foot: [["Total", "", String(totalSummaryCancelled), String(totalResponses)]],
      ...summaryTableOpts,
    });

    if (providers.length > 0) {
      const totalProviderJobs = providers.reduce((sum, p) => sum + p.count, 0);
      const totalProviderCancelled = providers.reduce((sum, p) => sum + (p.cancelled || 0), 0);
      const providerStartY = (doc.lastAutoTable?.finalY || summaryStartY) + 26;
      doc.setFontSize(11);
      doc.setTextColor(20);
      doc.text("Provider job summary", 40, providerStartY);
      autoTable(doc, {
        startY: providerStartY + 8,
        head: [["Provider", "Cancelled", "Jobs"]],
        body: providers.map((p) => [p.provider, String(p.cancelled || 0), String(p.count)]),
        foot: [["Total", String(totalProviderCancelled), String(totalProviderJobs)]],
        ...summaryTableOpts,
      });
    }

    const totalDispatched = operators.reduce((sum, o) => sum + o.dispatched, 0);
    const totalFinalized = operators.reduce((sum, o) => sum + o.finalized, 0);
    const totalCancelled = operators.reduce((sum, o) => sum + o.cancelled, 0);
    const operatorStartY = (doc.lastAutoTable?.finalY || summaryStartY) + 26;
    doc.setFontSize(11);
    doc.setTextColor(20);
    doc.text("Operator summary", 40, operatorStartY);
    autoTable(doc, {
      startY: operatorStartY + 8,
      head: [["Operator", "Dispatched", "Finalized", "Cancelled"]],
      body: operators.map((o) => [o.operator, String(o.dispatched), String(o.finalized), String(o.cancelled)]),
      foot: [["Total", String(totalDispatched), String(totalFinalized), String(totalCancelled)]],
      ...summaryTableOpts,
    });

    stampPdfFooter(doc);
    return doc;
  }

  async function previewPdf() {
    setBusy(true);
    try {
      const doc = await buildReportDoc();
      window.open(doc.output("bloburl"), "_blank");
    } catch (e) {
      showToast("Couldn't generate the preview — try again.", "error");
    }
    setBusy(false);
  }

  async function downloadPdf() {
    setBusy(true);
    try {
      const doc = await buildReportDoc();
      const label = reportType.charAt(0).toUpperCase() + reportType.slice(1);
      doc.save(`${label}-Report-${todayDDMMYY()}.pdf`);
      showToast("Report downloaded.");
    } catch (e) {
      showToast("Couldn't generate the PDF — try again.", "error");
    }
    setBusy(false);
  }

  return (
    <div>
      <SectionTitle icon={FileText} title="Reports" small />

      <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
        {["brief", "detailed"].map((t) => (
          <button
            key={t}
            onClick={() => setReportType(t)}
            style={{ padding: "8px 16px", borderRadius: 7, cursor: "pointer", border: `1px solid ${reportType === t ? "var(--navy)" : "var(--border)"}`, background: reportType === t ? "var(--navy)" : "var(--panel)", color: reportType === t ? "#fff" : "var(--text-dim)", fontWeight: 600, fontSize: 12.5, textTransform: "capitalize" }}
          >
            {t} report
          </button>
        ))}
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap", marginBottom: 18, padding: 12, borderRadius: 8, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
        <Field label="Search" style={{ marginBottom: 0, flex: "1 1 200px" }}>
          <input
            value={tableSearch}
            onChange={(e) => setTableSearch(e.target.value)}
            placeholder="Job #, site, patrolman, operator…"
            style={{ ...selectStyle, background: "var(--panel)" }}
          />
        </Field>
        <Field label="Date from" style={{ marginBottom: 0 }}>
          <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 160 }} />
        </Field>
        <Field label="From time" style={{ marginBottom: 0 }}>
          <Time24Input value={timeFrom} onChange={(e) => setTimeFrom(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 120 }} />
        </Field>
        <Field label="Date to" style={{ marginBottom: 0 }}>
          <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 160 }} />
        </Field>
        <Field label="To time" style={{ marginBottom: 0 }}>
          <Time24Input value={timeTo} onChange={(e) => setTimeTo(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 120 }} />
        </Field>
        {hasFilter && <button onClick={clearFilters} style={{ ...secondaryBtn, marginBottom: 0 }}><X size={13} /> Clear filters</button>}
        <button
          onClick={previewPdf}
          disabled={busy || rows.length === 0}
          style={{ ...secondaryBtn, marginBottom: 0, marginLeft: "auto", opacity: rows.length === 0 || busy ? 0.5 : 1, cursor: rows.length === 0 || busy ? "not-allowed" : "pointer" }}
        >
          <Eye size={14} /> {busy ? "Generating…" : "Preview"}
        </button>
        <button
          onClick={downloadPdf}
          disabled={busy || rows.length === 0}
          style={{ ...primaryBtn, marginBottom: 0, opacity: rows.length === 0 || busy ? 0.5 : 1, cursor: rows.length === 0 || busy ? "not-allowed" : "pointer" }}
        >
          <Download size={14} /> {busy ? "Generating…" : "Download PDF"}
        </button>
      </div>

      {!dateFrom && (
        <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: -10, marginBottom: 18 }}>
          Showing only what's still on the live board. Set a "Date from" to also pull in matching closed-out history from the archive.
        </div>
      )}

      {typeCounts.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>Job type breakdown</div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            {typeCounts.map((t) => (
              <div key={t.jobType} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
                <span>{t.label}</span>
                <span style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--accent)" }}>{t.count}</span>
              </div>
            ))}
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)", fontSize: 12.5, fontWeight: 700 }}>
              <span>Total</span>
              <span style={{ fontFamily: "var(--mono)", color: "var(--accent)" }}>{totalByType}</span>
            </div>
          </div>
        </div>
      )}

      {summary.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>Patrolman job summary</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {summary.map((s) => (
              <div key={`${s.patrolman}||${s.run}`} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
                <span><b>{s.patrolman}</b> on <b>{s.run}</b></span>
                <span style={{ color: "var(--text-dim)" }}>—</span>
                {s.cancelled > 0 && (
                  <>
                    <span style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--warn)" }}>{s.cancelled}</span>
                    <span style={{ color: "var(--text-dim)" }}>cancelled,</span>
                  </>
                )}
                <span style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--accent)" }}>{s.count}</span>
                <span style={{ color: "var(--text-dim)" }}>job{s.count !== 1 ? "s" : ""}</span>
              </div>
            ))}
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)", fontSize: 12.5, fontWeight: 700 }}>
              <span>Total</span>
              {totalSummaryCancelled > 0 && (
                <span style={{ fontFamily: "var(--mono)", color: "var(--warn)", marginLeft: "auto" }}>{totalSummaryCancelled} cancelled</span>
              )}
              <span style={{ fontFamily: "var(--mono)", color: "var(--accent)", marginLeft: totalSummaryCancelled > 0 ? 10 : "auto" }}>{totalResponses}</span>
              <span style={{ color: "var(--text-dim)", fontWeight: 400 }}>job{totalResponses !== 1 ? "s" : ""}</span>
            </div>
          </div>
        </div>
      )}

      {providers.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>Provider job summary</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {providers.map((p) => (
              <div key={p.provider} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
                <span><b>{p.provider}</b></span>
                {p.cancelled > 0 && (
                  <>
                    <span style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--warn)" }}>{p.cancelled}</span>
                    <span style={{ color: "var(--text-dim)" }}>cancelled,</span>
                  </>
                )}
                <span style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--accent)" }}>{p.count}</span>
                <span style={{ color: "var(--text-dim)" }}>job{p.count !== 1 ? "s" : ""}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {operators.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>Operator summary</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {operators.map((o) => (
              <div key={o.operator} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
                <span><b>{o.operator}</b></span>
                <span style={{ color: "var(--text-dim)", marginLeft: "auto" }}>{o.dispatched} dispatched</span>
                <span style={{ color: "var(--text-dim)" }}>·</span>
                <span style={{ color: "var(--text-dim)" }}>{o.finalized} finalized</span>
                <span style={{ color: "var(--text-dim)" }}>·</span>
                <span style={{ color: "var(--text-dim)" }}>{o.cancelled} cancelled</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>
        {rows.length} job{rows.length !== 1 ? "s" : ""} in this report — {cancelledCount} cancelled — Total charged <b style={{ color: "var(--accent)" }}>${totalCharged.toFixed(2)}</b>
      </div>

      {filtered.length === 0 ? (
        <Empty text="No jobs match this date/time range." />
      ) : rows.length === 0 ? (
        <Empty text="No jobs match this search." />
      ) : (
        <div style={{ overflow: "auto", maxHeight: "65vh", border: "1px solid var(--border)", borderRadius: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
            <thead>
              <tr style={{ background: "var(--panel-alt)" }}>
                {chargeColumns.map((c) => <th key={c} style={{ textAlign: "left", padding: "8px 10px", borderBottom: "1px solid var(--border)", whiteSpace: "nowrap", position: "sticky", top: 0, background: "var(--panel-alt)", zIndex: 1 }}>{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {displayRows.map((r, i) => (
                <tr key={i} style={{ background: "var(--panel)" }}>
                  {r.map((cell, ci) => <td key={ci} style={{ padding: "8px 10px", borderBottom: "1px solid var(--border)" }}>{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, accent }) {
  return (
    <div style={{ flex: "1 1 120px", padding: "14px 16px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
      <div style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--mono)", color: accent || "var(--text)" }}>{value}</div>
      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>{label}</div>
    </div>
  );
}

/* ---------------------------------------------------------------
   PATROLMAN VIEW
---------------------------------------------------------------- */

// A scrolling "can't miss it" reminder bar for Control Room (operator
// logins, and Dan's manager pilot — see OperatorView/ControlRoomShell,
// the only two places this is rendered) — never mounted anywhere a
// patrolman/provider session could reach it. Polls every 60s (notices
// change rarely, unlike the job board) and renders nothing at all when
// no notice is currently live — see noticeStatus in controlRoomNotices.js.
function NoticeTicker() {
  const [notices, setNotices] = useState([]);

  useEffect(() => {
    let cancelled = false;
    function load() {
      fetchNotices().then((n) => { if (!cancelled) setNotices(n); }).catch(() => {});
    }
    load();
    const interval = setInterval(load, 60000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  const live = notices.filter((n) => noticeStatus(n) === "live");
  if (live.length === 0) return null;

  const track = [...live, ...live]; // duplicated so the scroll loop has no gap

  return (
    <div style={{ display: "flex", alignItems: "center", height: 34, background: "var(--accent-dim)", borderBottom: "1px solid var(--accent)", overflow: "hidden" }}>
      <style>{`
        @keyframes notice-ticker-scroll { from { transform: translateX(0); } to { transform: translateX(-50%); } }
        .notice-ticker-track { animation: notice-ticker-scroll 26s linear infinite; }
        @media (prefers-reduced-motion: reduce) { .notice-ticker-track { animation: none; } }
      `}</style>
      <div style={{ flexShrink: 0, height: "100%", display: "flex", alignItems: "center", gap: 6, padding: "0 12px", background: "var(--accent)", color: "#3D2600", fontSize: 10.5, fontWeight: 800, letterSpacing: "0.04em", textTransform: "uppercase" }}>
        <Megaphone size={12} /> Notice
      </div>
      <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
        <div className="notice-ticker-track" style={{ display: "flex", gap: 48, whiteSpace: "nowrap", width: "max-content" }}>
          {track.map((n, i) => (
            <React.Fragment key={`${n.id}-${i}`}>
              {i > 0 && <span style={{ opacity: 0.45, color: "#3D2600" }}>●</span>}
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "#3D2600" }}>{n.text}</span>
            </React.Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}

// Dan-only — create/edit/remove the notices NoticeTicker scrolls through.
// Any operator/manager can read the list (see api/notices.js), but only
// Dan can write one, same gate as the rest of this Control Room pilot.
function ControlRoomNoticesManager() {
  const [notices, setNotices] = useState(null);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [text, setText] = useState("");
  const [showFrom, setShowFrom] = useState(toLocalInputValue(new Date().toISOString()));
  const [showUntil, setShowUntil] = useState(toLocalInputValue(new Date(Date.now() + 12 * 3600000).toISOString()));
  const [busy, setBusy] = useState(false);
  const showToast = useToast();
  const showConfirm = useConfirm();

  async function load() {
    try { setNotices(await fetchNotices()); setError(""); } catch (e) { setError(e.message || "Couldn't load notices."); }
  }
  useEffect(() => { load(); }, []);

  function startEdit(n) {
    setEditingId(n.id);
    setText(n.text);
    setShowFrom(toLocalInputValue(n.showFrom));
    setShowUntil(toLocalInputValue(n.showUntil));
  }
  function resetForm() {
    setEditingId(null);
    setText("");
    setShowFrom(toLocalInputValue(new Date().toISOString()));
    setShowUntil(toLocalInputValue(new Date(Date.now() + 12 * 3600000).toISOString()));
  }

  async function save() {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const payload = { text: text.trim(), showFrom: fromLocalInputValue(showFrom), showUntil: fromLocalInputValue(showUntil) };
      if (editingId) await updateNotice({ id: editingId, ...payload });
      else await createNotice(payload);
      showToast(editingId ? "Notice saved." : "Notice added.");
      resetForm();
      load();
    } catch (e) { showToast(e.message || "Couldn't save — try again.", "error"); }
    setBusy(false);
  }

  function remove(n) {
    showConfirm(`Remove this notice?\n\n"${n.text}"`, async () => {
      try { await removeNotice(n.id); showToast("Notice removed."); load(); } catch (e) { showToast(e.message || "Couldn't remove — try again.", "error"); }
    });
  }

  const NOTICE_STATUS_META = {
    live: { label: "Live now", color: "var(--ok)", bg: "#F0FDF4" },
    scheduled: { label: "Scheduled", color: "var(--warn)", bg: "var(--accent-dim)" },
    expired: { label: "Expired", color: "var(--text-dim)", bg: "var(--panel-alt)" },
  };

  const sorted = notices ? [...notices].sort((a, b) => new Date(b.showFrom) - new Date(a.showFrom)) : [];

  return (
    <div style={{ maxWidth: 640 }}>
      <SectionTitle icon={Megaphone} title={editingId ? "Edit notice" : "+ New notice"} small />
      <div style={{ padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", marginBottom: 20 }}>
        <Field label="Notice text">
          <textarea
            rows={2} value={text} onChange={(e) => setText(e.target.value)}
            placeholder={`e.g. "Westfield Loading Dock — lockup required 10:00pm–6:00am tonight, not the usual 11:00pm."`}
            style={{ ...selectStyle, resize: "vertical" }}
          />
        </Field>
        <div style={{ display: "flex", gap: 10 }}>
          <Field label="Show from" style={{ flex: 1 }}><input type="datetime-local" value={showFrom} onChange={(e) => setShowFrom(e.target.value)} style={selectStyle} /></Field>
          <Field label="Show until" style={{ flex: 1 }}><input type="datetime-local" value={showUntil} onChange={(e) => setShowUntil(e.target.value)} style={selectStyle} /></Field>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button disabled={!text.trim() || busy} onClick={save} style={{ ...primaryBtn, opacity: text.trim() ? 1 : 0.5 }}>{busy ? "Saving…" : editingId ? "Save changes" : "Save notice"}</button>
          {editingId && <button onClick={resetForm} style={secondaryBtn}>Cancel</button>}
        </div>
      </div>

      <SectionTitle icon={Megaphone} title="Notices" small />
      {error && <div style={{ color: "var(--breach)", fontSize: 12.5, marginBottom: 10 }}>{error}</div>}
      {notices === null && !error ? (
        <Empty text="Loading…" />
      ) : sorted.length === 0 ? (
        <Empty text="No notices yet." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {sorted.map((n) => {
            const status = noticeStatus(n);
            const meta = NOTICE_STATUS_META[status];
            return (
              <div key={n.id} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "11px 12px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
                <div style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: "0.03em", padding: "3px 8px", borderRadius: 999, flexShrink: 0, color: meta.color, background: meta.bg }}>{meta.label}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>{n.text}</div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 3 }}>
                    {status === "expired" ? "Showed" : "Showing"} {fmtDateTime(n.showFrom)} → {fmtDateTime(n.showUntil)}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                  <button onClick={() => startEdit(n)} title="Edit" style={iconBtn}><Pencil size={13} /></button>
                  <button onClick={() => remove(n)} title="Remove" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function JobAlertsBanner({
  title = "Get notified the moment a job is dispatched to you",
  subtitle = "Even with your phone locked — open the notification to confirm your ETA and acknowledge.",
  buttonLabel = "Turn on job alerts",
  toastText = "Job alerts turned on for this phone.",
}) {
  const [status, setStatus] = useState({ supported: true, permission: "default", subscribed: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const showToast = useToast();

  useEffect(() => { getPushStatus().then(setStatus); }, []);

  async function enable() {
    setBusy(true);
    setError("");
    try {
      await enableJobAlerts();
      setStatus(await getPushStatus());
      showToast(toastText);
    } catch (e) {
      setError(e.message || "Couldn't turn on alerts.");
    }
    setBusy(false);
  }

  if (!status.supported || status.subscribed) return null;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)", marginBottom: 16, flexWrap: "wrap" }}>
      <Bell size={15} color="var(--accent)" style={{ flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 200 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
          {status.permission === "denied"
            ? "Notifications are blocked for this site — enable them in your phone/browser settings, then reload this page."
            : subtitle}
        </div>
        {error && <div style={{ fontSize: 11, color: "var(--breach)", marginTop: 4 }}>{error}</div>}
      </div>
      {status.permission !== "denied" && (
        <button onClick={enable} disabled={busy} style={{ ...primaryBtn, flexShrink: 0, opacity: busy ? 0.6 : 1 }}>
          {busy ? "Turning on…" : buttonLabel}
        </button>
      )}
    </div>
  );
}

function StandDownNotices({ jobs, session, persist }) {
  const pending = [];
  jobs.forEach((job) => {
    (job.standDowns || []).forEach((sd) => {
      if (sd.patrolmanLoginName === session.loginName && !sd.acknowledgedAt) pending.push({ job, sd });
    });
  });
  if (!pending.length) return null;

  function acknowledge(job, sd) {
    const logEntry = {
      ts: new Date().toISOString(),
      actorLoginName: session.loginName,
      actorName: session.displayName,
      action: "Stand-down acknowledged",
      detail: `Confirmed job given to ${sd.reassignedTo}`,
    };
    const updatedJobs = jobs.map((j) => (j.id === job.id
      ? { ...j, standDowns: j.standDowns.map((x) => (x.id === sd.id ? { ...x, acknowledgedAt: new Date().toISOString() } : x)), activityLog: [...(j.activityLog || []), logEntry] }
      : j));
    persist(updatedJobs);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
      {pending.map(({ job, sd }) => (
        <div key={sd.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, background: "#FFFBEB", border: "1px solid var(--warn)55", flexWrap: "wrap" }}>
          <Bell size={15} color="var(--warn)" style={{ flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 200, fontSize: 12.5 }}>
            <b>{job.jobNumber} — {job.siteName}</b> has been given to {sd.reassignedTo}.
          </div>
          <button onClick={() => acknowledge(job, sd)} style={primaryBtn}><CheckCircle2 size={14} /> Acknowledge</button>
        </div>
      ))}
    </div>
  );
}

function PatrolmanView({ session, roster, jobs, persist, outcomePhrases, now, companyName, logoUrl }) {
  const [selectedId, setSelectedId] = useState(null);
  const [showIncidentForm, setShowIncidentForm] = useState(false);
  const [subTab, setSubTab] = useState("jobs");
  const [myAccount, setMyAccount] = useState(null);
  useEffect(() => {
    listAccounts().then((accts) => setMyAccount(accts.find((a) => a.loginName === session.loginName && a.role === session.role) || null)).catch(() => {});
  }, [session.loginName, session.role]);
  // Excludes "scheduled" jobs — they're assigned already (Control Room
  // picks the patrolman up front), but shouldn't appear here, beep, or
  // bank a push notification until promote-scheduled-jobs.js's cron pops
  // them to "dispatched" at their scheduled time (see ScheduledJobView).
  const mine = jobs.filter((j) => j.assigneeId === session.id && j.status !== "scheduled").sort((a, b) => new Date(b.dispatchTime) - new Date(a.dispatchTime));
  const selected = mine.find((j) => j.id === selectedId);
  const todaysRun = roster?.find((r) => r.date === rosterDateISO() && r.patrolmanLoginName === session.loginName)?.run || session.run;
  const isRosteredToday = roster?.some((r) => r.date === rosterDateISO() && r.patrolmanLoginName === session.loginName);

  if (selected) {
    return <div style={{ padding: 20, maxWidth: 520 }}><JobDetailPatrolman job={selected} jobs={jobs} session={session} persist={persist} outcomePhrases={outcomePhrases} now={now} roster={roster} companyName={companyName} logoUrl={logoUrl} onBack={() => setSelectedId(null)} /></div>;
  }

  return (
    <div style={{ padding: 20 }}>
      {isRosteredToday && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)", marginBottom: 12, fontSize: 11.5, color: "var(--text-dim)" }}>
          <MapPin size={13} color="var(--ok)" /> Live location sharing is on for your shift — Control Room can see where you are to route jobs faster. Stops the moment you sign out.
        </div>
      )}
      <StandDownNotices jobs={jobs} session={session} persist={persist} />
      <JobAlertsBanner />
      {myAccount && missingDocumentTypes(myAccount).length > 0 && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginBottom: 12, padding: "8px 12px", borderRadius: 8, border: "1px solid var(--warn)", background: "#FFFBEB", color: "#92400E", fontSize: 11.5 }}>
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
          Missing document{missingDocumentTypes(myAccount).length === 1 ? "" : "s"}: {missingDocumentTypes(myAccount).join(", ")} — upload from My Profile when you can.
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        {[["jobs", "My Jobs"], ["schedule", "My Schedule"], ["run", "My Run"], ["profile", "My Profile"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setSubTab(id)}
            style={{
              padding: "7px 14px", borderRadius: 999, border: `1px solid ${subTab === id ? "var(--navy)" : "var(--border)"}`,
              background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)",
              fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "jobs" && (
        <>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <SectionTitle icon={ShieldAlert} title={`My jobs — ${todaysRun}`} />
            <button onClick={() => setShowIncidentForm(true)} style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)66" }}>
              <AlertTriangle size={14} /> Report incident
            </button>
          </div>
          {mine.length === 0 ? (
            <Empty text="No jobs dispatched to you yet. New jobs will alert this device the moment control room sends one." />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 520 }}>
              {mine.map((j) => <JobCard key={j.id} job={j} now={now} onClick={() => setSelectedId(j.id)} roster={roster} />)}
            </div>
          )}
        </>
      )}
      {subTab === "schedule" && <PatrolShiftsView />}
      {subTab === "run" && <MyRunView />}
      {subTab === "profile" && (myAccount ? <MyProfileView session={session} account={myAccount} setAccount={setMyAccount} /> : <Empty text="Loading…" />)}
      {showIncidentForm && <IncidentReportModal session={session} onClose={() => setShowIncidentForm(false)} />}
    </div>
  );
}

// Patrolman/provider self-service profile documents — required types
// still let someone work if missing (see missingDocumentTypes below),
// they just show up flagged to the patrolman and to Dan in Staff. "Other"
// is a free-text label, not itself required.
const REQUIRED_DOCUMENT_TYPES = ["Security licence", "Driver's licence", "Visa / work rights"];
function missingDocumentTypes(account) {
  const have = new Set((account?.documents || []).map((d) => d.type));
  return REQUIRED_DOCUMENT_TYPES.filter((t) => !have.has(t));
}

const INCIDENT_CATEGORIES = ["Hazard / Safety", "Security breach", "Property damage", "Medical", "Suspicious activity", "Equipment fault", "Other"];
const INCIDENT_SEVERITIES = ["Low", "Medium", "High", "Critical"];

// Not tied to any dispatched job — an incident can happen during a patrol
// with no active job at all, so this is its own standalone modal rather
// than living inside JobDetailPatrolman. Photo capture/watermarking mirrors
// that same component's pattern exactly (see watermarkPhoto/resizePhotoPlain
// and addPhotosFromFiles's own comments above) — a draft id stands in for
// the eventual report id as the upload path's folder, since the real id
// isn't assigned until the report is actually created server-side.
function IncidentReportModal({ session, onClose }) {
  const draftIdRef = useRef(`incdraft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  const [siteName, setSiteName] = useState("");
  const [category, setCategory] = useState(INCIDENT_CATEGORIES[0]);
  const [severity, setSeverity] = useState(INCIDENT_SEVERITIES[0]);
  const [summary, setSummary] = useState("");
  const [details, setDetails] = useState("");
  const [photos, setPhotos] = useState([]);
  const [busy, setBusy] = useState(false);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(null);
  const cameraFileRef = useRef(null);
  const galleryFileRef = useRef(null);
  const showToast = useToast();

  async function addPhotosFromFiles(files, buildPhoto) {
    const toAdd = files.slice(0, MAX_ATTENDANCE_PHOTOS - photos.length);
    if (!toAdd.length) return;
    setBusy(true);
    const entries = [];
    for (const f of toAdd) {
      try {
        const photo = await buildPhoto(f);
        entries.push({ photo: { ...photo, localId: `${Date.now()}-${Math.random().toString(36).slice(2)}` }, file: f });
      } catch (err) { /* skip bad file */ }
    }
    setPhotos((p) => [...p, ...entries.map((e) => e.photo)]);
    setBusy(false);
    entries.forEach(({ photo, file }) => {
      uploadOriginalPhoto(draftIdRef.current, file).then((originalPath) => {
        if (originalPath) setPhotos((p) => p.map((ph) => (ph.localId === photo.localId ? { ...ph, originalPath } : ph)));
      });
    });
  }

  async function handleCameraFiles(e) {
    const files = Array.from(e.target.files || []);
    setBusy(true);
    const location = await getCurrentLocation();
    const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
    await addPhotosFromFiles(files, (f) => watermarkPhoto(f, "Incident", location, locationName));
    e.target.value = "";
  }
  async function handleGalleryFiles(e) {
    const files = Array.from(e.target.files || []);
    await addPhotosFromFiles(files, resizePhotoPlain);
    e.target.value = "";
  }

  async function submit() {
    if (!summary.trim() || submitBusy) return;
    setSubmitBusy(true);
    setError("");
    try {
      const location = await getCurrentLocation();
      const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
      const report = await submitIncidentReport({
        siteName: siteName.trim(),
        category, severity,
        summary: summary.trim(),
        details: details.trim(),
        photos: photos.map(({ localId, ...rest }) => rest),
        location: location ? { lat: location.lat, lon: location.lon } : null,
        locationName,
      });
      setSubmitted(report);
      showToast(`Incident reported — ${report.id}.`);
    } catch (err) {
      setError(err.message || "Couldn't submit this report — try again.");
    }
    setSubmitBusy(false);
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50, padding: 16 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 480, maxWidth: "100%", maxHeight: "90vh", overflowY: "auto", padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <SectionTitle icon={AlertTriangle} title="Report incident" small />
          <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>

        {submitted ? (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--ok)", fontSize: 13, fontWeight: 700, marginBottom: 8 }}>
              <CheckCircle2 size={15} /> Reported as {submitted.id}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 16 }}>Control room will review this report.</div>
            <button onClick={onClose} style={{ ...primaryBtn, width: "100%", justifyContent: "center" }}>Done</button>
          </div>
        ) : (
          <div>
            <Field label="Site / location"><input value={siteName} onChange={(e) => setSiteName(e.target.value)} placeholder="e.g. Gate 19, Kyeemagh Ave" style={selectStyle} /></Field>
            <div style={{ display: "flex", gap: 12 }}>
              <Field label="Category" style={{ flex: 1 }}>
                <select value={category} onChange={(e) => setCategory(e.target.value)} style={selectStyle}>
                  {INCIDENT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </Field>
              <Field label="Severity" style={{ flex: 1 }}>
                <select value={severity} onChange={(e) => setSeverity(e.target.value)} style={selectStyle}>
                  {INCIDENT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </Field>
            </div>
            <Field label="What happened"><input value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Short description" style={selectStyle} /></Field>
            <Field label="Details (optional)"><UpperTextarea rows={3} value={details} onChange={setDetails} style={{ ...selectStyle, resize: "vertical", fontFamily: "var(--sans)" }} /></Field>

            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", margin: "4px 0 8px" }}>Photos</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {photos.map((p, i) => (
                <div key={i} style={{ position: "relative" }}>
                  <img src={p.dataUrl} alt="" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)" }} />
                  <button onClick={() => setPhotos(photos.filter((_, idx) => idx !== i))} style={{ position: "absolute", top: -6, right: -6, background: "var(--breach)", border: "none", borderRadius: "50%", width: 18, height: 18, color: "#fff", cursor: "pointer" }}><X size={11} /></button>
                </div>
              ))}
              {photos.length < MAX_ATTENDANCE_PHOTOS && (
                <>
                  <button onClick={() => cameraFileRef.current?.click()} disabled={busy} style={{ width: 72, height: 72, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel-alt)", color: "var(--text-dim)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}>
                    <Camera size={16} /><span style={{ fontSize: 10 }}>{busy ? "…" : "Take photo"}</span>
                  </button>
                  <button onClick={() => galleryFileRef.current?.click()} disabled={busy} style={{ width: 72, height: 72, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel-alt)", color: "var(--text-dim)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}>
                    <ImageIcon size={16} /><span style={{ fontSize: 10 }}>{busy ? "…" : "Gallery"}</span>
                  </button>
                </>
              )}
              <input ref={cameraFileRef} type="file" accept="image/*" capture="environment" multiple hidden onChange={handleCameraFiles} />
              <input ref={galleryFileRef} type="file" accept="image/*" multiple hidden onChange={handleGalleryFiles} />
            </div>

            {error && (
              <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginTop: 12, padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", color: "#B91C1C", fontSize: 12.5, fontWeight: 600 }}>
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} /> {error}
              </div>
            )}
            <button disabled={!summary.trim() || submitBusy} onClick={submit} style={{ ...primaryBtn, width: "100%", marginTop: 16, justifyContent: "center", opacity: summary.trim() && !submitBusy ? 1 : 0.4 }}>
              <Send size={14} /> {submitBusy ? "Submitting…" : "Submit report"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// A patrolman's own rostered shifts at Permanent Patrol Sites — confirm,
// clock in/out (GPS-validated against the site's geofence server-side —
// see api/patrol-shifts.js), and suggest a correction afterward if the
// clocked times are wrong. Separate from "My Jobs" (alarm-response
// dispatch) — a shift is a different, parallel concept.
function PatrolShiftsView() {
  const [shifts, setShifts] = useState(null);
  const [error, setError] = useState("");

  async function load() {
    try { setShifts(await fetchMyShifts()); setError(""); } catch (e) { setError(e.message || "Couldn't load your schedule."); }
  }
  useEffect(() => { load(); }, []);

  function onChanged(updated) {
    setShifts((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  }

  if (shifts === null) return <Empty text={error || "Loading your schedule…"} />;

  const sorted = [...shifts].sort((a, b) => new Date(`${a.date}T${a.startTime}`) - new Date(`${b.date}T${b.startTime}`));

  return (
    <div>
      {sorted.length === 0 ? (
        <Empty text="No shifts rostered for you yet." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 520 }}>
          {sorted.map((s) => <PatrolShiftCard key={s.id} shift={s} onChanged={onChanged} />)}
        </div>
      )}
    </div>
  );
}

function PatrolShiftCard({ shift, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showClockInNote, setShowClockInNote] = useState(false);
  const [clockInNote, setClockInNote] = useState("");
  const [showClockOutNote, setShowClockOutNote] = useState(false);
  const [clockOutNote, setClockOutNote] = useState("");
  const [showCorrection, setShowCorrection] = useState(false);
  const showToast = useToast();

  const { start: rosteredStartIso, end: rosteredEndIso } = rosteredShiftStartEndIso(shift.date, shift.startTime, shift.endTime);
  const startMs = new Date(rosteredStartIso).getTime();
  const endMs = new Date(rosteredEndIso).getTime();
  const now = Date.now();
  const isPast = now > endMs;
  const clockableWindowOpen = now >= startMs - 15 * 60000;
  const onShift = shift.attendance?.clockInAt && !shift.attendance?.clockOutAt;
  const done = !!shift.attendance?.clockOutAt;
  const declined = shift.confirmation === "declined";

  async function respond(answer) {
    setBusy(true); setError("");
    try {
      const result = await respondToShift(shift.id, answer);
      onChanged(result.shift);
    } catch (e) { setError(e.message || "Couldn't respond."); }
    setBusy(false);
  }

  async function doClockIn() {
    setBusy(true); setError("");
    try {
      const location = await getCurrentLocation();
      const result = await clockShift({ shiftId: shift.id, kind: "in", lat: location?.lat, lng: location?.lon, accuracy: location?.accuracy, note: clockInNote });
      if (!result.ok) setError(result.error);
      else { onChanged(result.shift); showToast("Clocked in."); setShowClockInNote(false); setClockInNote(""); }
    } catch (e) { setError(e.message || "Couldn't clock in."); }
    setBusy(false);
  }

  async function doClockOut() {
    setBusy(true); setError("");
    try {
      const location = await getCurrentLocation();
      const result = await clockShift({ shiftId: shift.id, kind: "out", lat: location?.lat, lng: location?.lon, accuracy: location?.accuracy, note: clockOutNote });
      if (!result.ok) {
        setError(result.error);
        if (result.error?.includes("needs a reason")) setShowClockOutNote(true);
      } else {
        onChanged(result.shift); showToast("Clocked out."); setShowClockOutNote(false); setClockOutNote("");
      }
    } catch (e) { setError(e.message || "Couldn't clock out."); }
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
      <div style={{ fontSize: 13.5, fontWeight: 700 }}>{shift.siteName}</div>
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 2 }}>
        {new Date(`${shift.date}T00:00:00`).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })} · {shift.startTime}–{shift.endTime}
      </div>

      {declined && <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 8 }}>You declined this shift.</div>}

      {!declined && shift.confirmation === "pending" && !isPast && (
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <button disabled={busy} onClick={() => respond("confirmed")} style={primaryBtn}>Confirm</button>
          <button disabled={busy} onClick={() => respond("declined")} style={secondaryBtn}>Can't make it</button>
        </div>
      )}

      {!declined && shift.confirmation !== "pending" && !done && (
        <div style={{ marginTop: 10 }}>
          {onShift ? (
            <>
              <div style={{ fontSize: 12, color: "var(--ok)", fontWeight: 600, marginBottom: 8 }}>On duty since {fmtTime(shift.attendance.clockInAt)}</div>
              {showClockOutNote ? (
                <input value={clockOutNote} onChange={(e) => setClockOutNote(e.target.value)} placeholder="Note (optional) — e.g. reason for clocking out early" style={{ ...selectStyle, marginBottom: 8 }} />
              ) : (
                <button onClick={() => setShowClockOutNote(true)} style={{ ...secondaryBtn, padding: "4px 10px", fontSize: 11, marginBottom: 8 }}>+ Add a note</button>
              )}
              <button disabled={busy} onClick={doClockOut} style={{ ...primaryBtn, background: "var(--breach)" }}>{busy ? "…" : "Clock out"}</button>
            </>
          ) : clockableWindowOpen && !isPast ? (
            <>
              {showClockInNote ? (
                <input value={clockInNote} onChange={(e) => setClockInNote(e.target.value)} placeholder="Note (optional) — e.g. reason if you're late" style={{ ...selectStyle, marginBottom: 8 }} />
              ) : (
                <button onClick={() => setShowClockInNote(true)} style={{ ...secondaryBtn, padding: "4px 10px", fontSize: 11, marginBottom: 8 }}>+ Add a note</button>
              )}
              <button disabled={busy} onClick={doClockIn} style={primaryBtn}>{busy ? "…" : "Clock in"}</button>
            </>
          ) : !isPast ? (
            <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Clock-in opens 15 minutes before the shift starts.</div>
          ) : (
            <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>This shift has ended — you didn't clock in.</div>
          )}
        </div>
      )}

      {done && (
        <div style={{ marginTop: 10, fontSize: 12 }}>
          <div>Clocked {fmtTime(shift.attendance.clockInAt)} – {fmtTime(shift.attendance.clockOutAt)}</div>
          {shift.attendance.clockInNote && <div style={{ color: "var(--text-dim)", fontSize: 11 }}>Clock-in note: "{shift.attendance.clockInNote}"</div>}
          {shift.attendance.clockOutNote && <div style={{ color: "var(--text-dim)", fontSize: 11 }}>Clock-out note: "{shift.attendance.clockOutNote}"</div>}
          {shift.timesheet?.status === "approved" && <div style={{ color: "var(--ok)", marginTop: 4 }}>Approved: {fmtTime(shift.timesheet.approvedStart)} – {fmtTime(shift.timesheet.approvedEnd)}</div>}
          {shift.timesheet?.status === "rejected" && <div style={{ color: "var(--breach)", marginTop: 4 }}>Rejected{shift.timesheet.rejectReason ? `: ${shift.timesheet.rejectReason}` : ""}</div>}
          {shift.timesheet?.status !== "approved" && !showCorrection && (
            <button onClick={() => setShowCorrection(true)} style={{ ...secondaryBtn, marginTop: 8, padding: "5px 10px", fontSize: 11.5 }}>Suggest a correction</button>
          )}
          {showCorrection && <ShiftCorrectionForm shift={shift} onDone={(updated) => { onChanged(updated); setShowCorrection(false); }} onCancel={() => setShowCorrection(false)} />}
        </div>
      )}

      {error && <div style={{ color: "var(--breach)", fontSize: 11.5, marginTop: 8 }}>{error}</div>}
    </div>
  );
}

function ShiftCorrectionForm({ shift, onDone, onCancel }) {
  const [start, setStart] = useState(toLocalInputValue(shift.attendance?.clockInAt || `${shift.date}T${shift.startTime}:00`));
  const [end, setEnd] = useState(toLocalInputValue(shift.attendance?.clockOutAt || `${shift.date}T${shift.endTime}:00`));
  const [breakMinutes, setBreakMinutes] = useState(shift.timesheet?.guardBreakMinutes ?? "");
  const [note, setNote] = useState(shift.timesheet?.guardNote || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (!note.trim()) { setError("A note explaining the correction is required."); return; }
    setBusy(true); setError("");
    try {
      const result = await suggestTimesheet({
        shiftId: shift.id, start: fromLocalInputValue(start), end: fromLocalInputValue(end),
        breakMinutes: breakMinutes === "" ? null : Number(breakMinutes), note,
      });
      onDone(result.shift);
    } catch (e) { setError(e.message || "Couldn't submit."); }
    setBusy(false);
  }

  return (
    <div style={{ marginTop: 8, padding: 10, borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel-alt)" }}>
      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
        <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
        <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
      </div>
      <input type="number" min={0} value={breakMinutes} onChange={(e) => setBreakMinutes(e.target.value)} placeholder="Break (minutes)" style={{ ...selectStyle, fontSize: 12, marginBottom: 8 }} />
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why does this need correcting?" style={{ ...selectStyle, fontSize: 12, marginBottom: 8 }} />
      {error && <div style={{ color: "var(--breach)", fontSize: 11, marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={onCancel} style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11.5 }}>Cancel</button>
        <button disabled={busy} onClick={submit} style={{ ...primaryBtn, padding: "5px 10px", fontSize: 11.5 }}>{busy ? "Submitting…" : "Submit"}</button>
      </div>
    </div>
  );
}

// A patrolman's assigned multi-site Run Sheet — start at the run's shared
// geofenced start/finish point (see RunStartPointEditor in Control
// Room), tap off each site as it's visited, then finish back at the
// same point. Separate from "My Schedule" above (a single-site shift's
// own geofence) — a run spans several sites sharing one start/finish.
function MyRunView() {
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState("");

  async function load() {
    try { setRuns(await fetchMyRuns()); setError(""); } catch (e) { setError(e.message || "Couldn't load your run."); }
  }
  useEffect(() => { load(); }, []);

  if (error) return <div style={{ color: "var(--breach)", fontSize: 12.5 }}>{error}</div>;
  if (runs === null) return <Empty text="Loading…" />;
  if (runs.length === 0) return <Empty text="No run sheet assigned to you yet." />;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 520 }}>
      {runs.map((r) => <MyRunCard key={r.runSheet.id} data={r} onChanged={load} />)}
    </div>
  );
}

function MyRunCard({ data, onChanged }) {
  const { runSheet, startPoint, log } = data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const showToast = useToast();

  const started = !!log?.startedAt;
  const finished = !!log?.finishedAt;
  const visitedIds = new Set((log?.siteVisits || []).map((v) => v.siteId));
  const allVisited = runSheet.sites.length > 0 && runSheet.sites.every((s) => visitedIds.has(s.id));

  async function doStart() {
    setBusy(true); setError("");
    try {
      const location = await getCurrentLocation();
      const result = await startRun({ runSheetId: runSheet.id, lat: location?.lat, lng: location?.lon, accuracy: location?.accuracy });
      if (!result.ok) setError(result.error);
      else { showToast("Run started."); onChanged(); }
    } catch (e) { setError(e.message || "Couldn't start the run."); }
    setBusy(false);
  }

  async function doVisit(siteId) {
    setBusy(true); setError("");
    try {
      await visitRunSite({ runSheetId: runSheet.id, siteId });
      onChanged();
    } catch (e) { setError(e.message || "Couldn't log that visit."); }
    setBusy(false);
  }

  async function doFinish() {
    setBusy(true); setError("");
    try {
      const location = await getCurrentLocation();
      const result = await finishRun({ runSheetId: runSheet.id, lat: location?.lat, lng: location?.lon, accuracy: location?.accuracy });
      if (!result.ok) setError(result.error);
      else { showToast("Run finished."); onChanged(); }
    } catch (e) { setError(e.message || "Couldn't finish the run."); }
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
      <div style={{ fontSize: 13.5, fontWeight: 700 }}>{runSheet.name}</div>
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 2 }}>{runSheet.region} · {runSheet.sites.length} site{runSheet.sites.length === 1 ? "" : "s"}</div>
      {startPoint?.address && <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 2 }}>Start/finish: {startPoint.address}</div>}

      {!started ? (
        <button disabled={busy} onClick={doStart} style={{ ...primaryBtn, marginTop: 10 }}>{busy ? "Starting…" : "Start run"}</button>
      ) : (
        <>
          <div style={{ fontSize: 11.5, color: "var(--ok)", marginTop: 10 }}>Started {fmtTime(log.startedAt)}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
            {runSheet.sites.map((s) => {
              const visited = visitedIds.has(s.id);
              return (
                <button
                  key={s.id} disabled={busy || finished || visited}
                  onClick={() => doVisit(s.id)}
                  style={{
                    display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderRadius: 7, textAlign: "left",
                    border: `1px solid ${visited ? "var(--ok)" : "var(--border)"}`, background: visited ? "#F0FDF4" : "var(--panel-alt)",
                    cursor: busy || finished || visited ? "default" : "pointer",
                  }}
                >
                  <CheckCircle2 size={15} color={visited ? "var(--ok)" : "var(--text-dim)"} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{s.name}</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{visited ? `Visited ${fmtTime(log.siteVisits.find((v) => v.siteId === s.id).visitedAt)}` : (s.address || "")}</div>
                  </div>
                </button>
              );
            })}
          </div>
          {finished ? (
            <div style={{ fontSize: 11.5, color: "var(--ok)", marginTop: 10, fontWeight: 600 }}>Finished {fmtTime(log.finishedAt)}</div>
          ) : (
            <button disabled={busy || !allVisited} onClick={doFinish} style={{ ...primaryBtn, marginTop: 10, opacity: allVisited ? 1 : 0.5 }}>
              {busy ? "Finishing…" : allVisited ? "Finish run" : `Visit all sites to finish (${visitedIds.size}/${runSheet.sites.length})`}
            </button>
          )}
        </>
      )}
      {error && <div style={{ color: "var(--breach)", fontSize: 11.5, marginTop: 8 }}>{error}</div>}
    </div>
  );
}

// A patrolman/provider's own profile — contact/bank details they can
// edit themselves (saves immediately, same trust level as any other
// profile field), and the compliance documents they upload themselves.
// A required document that's missing never blocks anything — it just
// shows up flagged here and to Dan in Staff (see missingDocumentTypes).
function MyProfileView({ session, account, setAccount }) {
  const [contactNumber, setContactNumber] = useState(account.contactNumber || "");
  const [securityLicenceNumber, setSecurityLicenceNumber] = useState(account.securityLicenceNumber || "");
  const [bankName, setBankName] = useState(account.bankName || "");
  const [bankAccountName, setBankAccountName] = useState(account.bankAccountName || "");
  const [bsb, setBsb] = useState(account.bsb || "");
  const [bankAccountNumber, setBankAccountNumber] = useState(account.bankAccountNumber || "");
  const [saving, setSaving] = useState(false);
  const showToast = useToast();

  async function saveProfile() {
    setSaving(true);
    try {
      const updated = await updateMyAccount({
        contactNumber: contactNumber.trim(), securityLicenceNumber: securityLicenceNumber.trim(),
        bankName: bankName.trim(), bankAccountName: bankAccountName.trim(), bsb: bsb.trim(), bankAccountNumber: bankAccountNumber.trim(),
      });
      setAccount(updated);
      showToast("Profile saved.");
    } catch (e) { showToast(e.message || "Couldn't save — try again.", "error"); }
    setSaving(false);
  }

  async function saveDocuments(documents) {
    try {
      const updated = await updateMyAccount({ documents });
      setAccount(updated);
    } catch (e) { showToast(e.message || "Couldn't save that document — try again.", "error"); }
  }

  const missing = missingDocumentTypes(account);

  return (
    <div style={{ maxWidth: 520 }}>
      <SectionTitle icon={Users} title="My Profile" />
      {missing.length > 0 && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginBottom: 14, padding: 10, borderRadius: 8, border: "1px solid var(--warn)", background: "#FFFBEB", color: "#92400E", fontSize: 12 }}>
          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          Missing document{missing.length === 1 ? "" : "s"}: {missing.join(", ")}. You can still work — upload {missing.length === 1 ? "it" : "them"} below when you can.
        </div>
      )}

      <SectionTitle icon={Phone} title="Contact & licence" small />
      <Field label="Contact number"><input value={contactNumber} onChange={(e) => setContactNumber(e.target.value)} style={selectStyle} /></Field>
      <Field label="Security licence number"><input value={securityLicenceNumber} onChange={(e) => setSecurityLicenceNumber(e.target.value)} style={selectStyle} /></Field>

      <div style={{ height: 14 }} />
      <SectionTitle icon={Landmark} title="Bank details" small />
      <div style={{ display: "flex", gap: 10 }}>
        <Field label="Bank name" style={{ flex: 1 }}><input value={bankName} onChange={(e) => setBankName(e.target.value)} style={selectStyle} /></Field>
        <Field label="Account name" style={{ flex: 1 }}><input value={bankAccountName} onChange={(e) => setBankAccountName(e.target.value)} style={selectStyle} /></Field>
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <Field label="BSB" style={{ width: 120 }}><input value={bsb} onChange={(e) => setBsb(e.target.value)} style={selectStyle} /></Field>
        <Field label="Account number" style={{ flex: 1 }}><input value={bankAccountNumber} onChange={(e) => setBankAccountNumber(e.target.value)} style={selectStyle} /></Field>
      </div>
      <button disabled={saving} onClick={saveProfile} style={{ ...primaryBtn, marginTop: 6, marginBottom: 20 }}>{saving ? "Saving…" : "Save"}</button>

      <SectionTitle icon={FileText} title="Documents" small />
      <MyDocumentsEditor documents={account.documents || []} onSave={saveDocuments} />
    </div>
  );
}

function MyDocumentsEditor({ documents, onSave }) {
  const [otherLabel, setOtherLabel] = useState("");
  const [busyType, setBusyType] = useState(null);
  const showToast = useToast();
  const fileRefs = useRef({});

  const byType = new Map(documents.filter((d) => d.type !== "Other").map((d) => [d.type, d]));
  const others = documents.filter((d) => d.type === "Other");

  async function handleUpload(type, label, file) {
    if (!file) return;
    setBusyType(type);
    try {
      const path = await uploadOriginalPhoto(`doc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, file);
      if (!path) { showToast("Couldn't upload that file — try again.", "error"); setBusyType(null); return; }
      const next = [
        ...documents.filter((d) => !(d.type === type && d.type !== "Other")),
        { id: `doc_${Date.now()}`, type, label, path, uploadedAt: new Date().toISOString() },
      ];
      await onSave(next);
      showToast("Document uploaded.");
      if (type === "Other") setOtherLabel("");
    } finally {
      setBusyType(null);
    }
  }

  function removeDoc(id) {
    onSave(documents.filter((d) => d.id !== id));
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {REQUIRED_DOCUMENT_TYPES.map((type) => {
        const doc = byType.get(type);
        return (
          <div key={type} style={{ padding: "9px 12px", borderRadius: 7, border: `1px solid ${doc ? "var(--border)" : "var(--warn)"}`, background: "var(--panel)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>{type}</div>
                <div style={{ fontSize: 11, color: doc ? "var(--text-dim)" : "var(--warn)" }}>
                  {doc ? `Uploaded ${fmtDateTime(doc.uploadedAt)}` : "Missing — upload when you can"}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {doc && <button onClick={() => openOriginalPhoto(doc.path, showToast)} style={{ ...secondaryBtn, fontSize: 11, padding: "5px 9px" }}>View</button>}
                <input ref={(el) => (fileRefs.current[type] = el)} type="file" accept="image/*,application/pdf" style={{ display: "none" }} onChange={(e) => handleUpload(type, type, e.target.files?.[0])} />
                <button disabled={busyType === type} onClick={() => fileRefs.current[type]?.click()} style={{ ...secondaryBtn, fontSize: 11, padding: "5px 9px" }}>
                  {busyType === type ? "Uploading…" : doc ? "Replace" : "Upload"}
                </button>
              </div>
            </div>
          </div>
        );
      })}

      {others.map((doc) => (
        <div key={doc.id} style={{ padding: "9px 12px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>{doc.label || "Other document"}</div>
              <div style={{ fontSize: 11, color: "var(--text-dim)" }}>Uploaded {fmtDateTime(doc.uploadedAt)}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button onClick={() => openOriginalPhoto(doc.path, showToast)} style={{ ...secondaryBtn, fontSize: 11, padding: "5px 9px" }}>View</button>
              <button onClick={() => removeDoc(doc.id)} style={{ ...secondaryBtn, fontSize: 11, padding: "5px 9px", color: "var(--breach)" }}>Remove</button>
            </div>
          </div>
        </div>
      ))}

      <div style={{ padding: "9px 12px", borderRadius: 7, border: "1px dashed var(--border)", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <input value={otherLabel} onChange={(e) => setOtherLabel(e.target.value)} placeholder="Other document name (e.g. First aid certificate)" style={{ ...selectStyle, fontSize: 12, flex: 1, minWidth: 180 }} />
        <input ref={(el) => (fileRefs.current["Other"] = el)} type="file" accept="image/*,application/pdf" style={{ display: "none" }} onChange={(e) => handleUpload("Other", otherLabel.trim() || "Other document", e.target.files?.[0])} />
        <button disabled={!otherLabel.trim() || busyType === "Other"} onClick={() => fileRefs.current["Other"]?.click()} style={{ ...secondaryBtn, fontSize: 11.5, opacity: otherLabel.trim() ? 1 : 0.5 }}>
          {busyType === "Other" ? "Uploading…" : "+ Add"}
        </button>
      </div>
    </div>
  );
}

// Blocks acknowledgement until an ETA is actually entered — onConfirm only
// ever fires with a non-empty one, so callers never need to re-check.
function EtaModal({ onConfirm, onClose }) {
  const [text, setText] = useState("");
  const canConfirm = text.trim();

  function confirm() {
    if (!canConfirm) return;
    onConfirm({ label: text.trim() });
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, width: 380, maxWidth: "90%", padding: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <SectionTitle icon={Clock} title="Confirm your ETA" small />
          <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 14 }}>
          Let control room know your ETA and a brief reason before acknowledging this job.
        </div>
        <textarea
          rows={3}
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. 60 minutes — heavy traffic on the highway"
          style={{ ...selectStyle, resize: "vertical", marginBottom: 12 }}
        />
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onClose} style={secondaryBtn}>Cancel</button>
          <button
            onClick={confirm}
            disabled={!canConfirm}
            style={{ ...primaryBtn, flex: 1, justifyContent: "center", opacity: canConfirm ? 1 : 0.5, cursor: canConfirm ? "pointer" : "not-allowed" }}
          >
            <CheckCircle2 size={14} /> Confirm & acknowledge
          </button>
        </div>
      </div>
    </div>
  );
}

function JobDetailPatrolman({ job, jobs, session, persist, outcomePhrases, now, onBack, roster, companyName, logoUrl }) {
  const isCancelled = job.status === "cancelled";
  // Control room sent this back for a correction/addition — treated like
  // a not-yet-submitted job below so the outcome form reopens (pre-filled
  // with what was already submitted, since outcome/docketNo/photos all
  // default from the job's current fields), rather than like a normal
  // completed submission.
  const needsAction = job.status === "needsAction";
  const submitted = job.status !== "dispatched" && !needsAction && !isCancelled;
  const isOnsite = !!job.onsiteTime;
  const isRandomPatrol = job.jobType === "randomPatrol";
  const patrolLogsArr = job.patrolLogs || [];
  // The one pass that's been marked onsite but not yet submitted (at most
  // one at a time) — null means there's no pass currently in progress,
  // either because the patrolman hasn't started the next one yet, or
  // (once patrolsDone) because every required pass is already finished.
  const currentPatrol = isRandomPatrol ? patrolLogsArr.find((p) => !p.offsiteTime) || null : null;
  const { completed: patrolsCompleted, required: patrolsRequired } = patrolProgress(job);
  const patrolsDone = isRandomPatrol && patrolsRequired > 0 && patrolsCompleted >= patrolsRequired;
  // A Random Patrol job has no single arrival/departure — the outcome form
  // unlocks per pass, the moment that specific pass is marked onsite, not
  // once every pass is done (that used to gate the *whole job's* outcome
  // form behind the very last patrol, leaving no way to close out pass 1
  // on its own).
  const readyForOutcome = isRandomPatrol ? !!currentPatrol : isOnsite;
  // Each random-patrol pass gets its own draft/photo key (job.id doesn't
  // change between passes, so without this, pass 2's form would start out
  // holding pass 1's already-submitted text) — see submit()'s matching
  // per-pass photo key.
  const draftKey = isRandomPatrol ? (currentPatrol ? `${job.id}:p${currentPatrol.index}` : null) : job.id;
  // A still-in-progress job restores whatever outcome text, docket number,
  // and photos were last saved before the tab closed, crashed, or lost
  // signal — see jobDraft.js. A job the server already shows as
  // submitted/cancelled never needs one, so none is loaded for it.
  const initialDraft = !submitted && !isCancelled && draftKey ? loadJobDraft(draftKey) : null;
  const [outcome, setOutcome] = useState(initialDraft?.outcome ?? (isRandomPatrol ? "" : job.outcomeNotes ?? ""));
  const [docketNo, setDocketNo] = useState(initialDraft?.docketNo ?? (isRandomPatrol ? "" : job.docketNo ?? ""));
  const [photos, setPhotos] = useState(initialDraft?.photos ?? []);
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  // A failed submit also shows a toast, but that vanishes on its own after
  // a couple of seconds — easy to miss on a phone in the field, which is
  // exactly how a patrolman can walk away believing a submission went
  // through when it never left the device. This banner stays on screen
  // until the next submit attempt (success or failure) replaces it.
  const [submitError, setSubmitError] = useState(null);
  const [showEtaModal, setShowEtaModal] = useState(false);
  const cameraFileRef = useRef(null);
  const galleryFileRef = useRef(null);
  // Original-photo uploads now run in the background (see
  // addPhotosFromFiles) instead of blocking photo capture — this is what
  // lets submit() still wait for them specifically, rather than racing
  // past one that's still in flight and permanently submitting that photo
  // without its "View original" link (nothing re-patches a photo after
  // it's already been saved to the server).
  const pendingUploadsRef = useRef(new Map());
  const showToast = useToast();

  // Already-submitted jobs have their photos in their own key, not on
  // `job` — see jobPhotos.js. A job still being worked has none to fetch yet
  // (unless a draft above already restored some). Not relevant to Random
  // Patrol (each pass has its own photos, fetched by RandomPatrolHistory
  // instead), where job.photoCount stays 0 throughout.
  useEffect(() => {
    if (!isRandomPatrol && job.photoCount > 0) fetchJobPhotos(job.id).then(setPhotos);
  }, [job.id, job.photoCount, isRandomPatrol]);

  // Resets the outcome form between random-patrol passes — job.id doesn't
  // change between passes (same job, over its whole N-patrol window), so
  // without this, the fields above would only ever be initialized once,
  // on the very first pass, and keep showing it forever after.
  useEffect(() => {
    if (!isRandomPatrol) return;
    const draft = draftKey ? loadJobDraft(draftKey) : null;
    setOutcome(draft?.outcome ?? "");
    setDocketNo(draft?.docketNo ?? "");
    setPhotos(draft?.photos ?? []);
    setSubmitError(null);
    // eslint-disable-next-line
  }, [draftKey, isRandomPatrol]);

  // Mirrors outcome/docketNo/photos into localStorage as they change, so a
  // dropped connection or a killed tab never costs the patrolman the work —
  // cleared only once submit() actually confirms the job saved, never on a
  // failure. Debounced so typing doesn't re-serialize the whole draft
  // (photos included) on every keystroke. Once the server shows this job as
  // already submitted/cancelled — including right after this component's
  // own successful submit() — any draft is stale and removed. Random
  // Patrol clears its own per-pass draft explicitly inside submit() instead
  // (by the time this effect would next run, draftKey has already moved on
  // to the next pass or gone null, too late to clear the right key).
  useEffect(() => {
    if (isRandomPatrol) {
      if (!draftKey) return;
      const t = setTimeout(() => saveJobDraft(draftKey, { outcome, docketNo, photos }), 400);
      return () => clearTimeout(t);
    }
    if (submitted || isCancelled) {
      clearJobDraft(job.id);
      return;
    }
    const t = setTimeout(() => saveJobDraft(job.id, { outcome, docketNo, photos }), 400);
    return () => clearTimeout(t);
  }, [job.id, draftKey, isRandomPatrol, submitted, isCancelled, outcome, docketNo, photos]);

  // Quick-phrases just fill in a starting point — appended (not replacing
  // anything already typed) so the field stays fully editable. Skipped if
  // the field already ends with this exact phrase, so a fumbled double-tap
  // on the chip doesn't paste it in twice.
  function applyPhrase(text) {
    const upper = text.toUpperCase();
    setOutcome((prev) => {
      const trimmed = prev.trim();
      if (trimmed.toUpperCase().endsWith(upper)) return prev;
      return trimmed ? `${trimmed} ${upper}` : upper;
    });
  }

  // Builds the compressed preview for each file (fast — local canvas work,
  // no network) and adds it to `photos` immediately, then kicks off each
  // file's full-resolution upload to Storage in the background rather than
  // waiting on it — that upload is a real network round trip (can take
  // several seconds on a weak connection, the exact scenario field
  // patrolmen hit) and is purely best-effort to begin with (see
  // uploadOriginalPhoto's own comment: a failed original upload only
  // costs the "View original" link, never the attached photo itself). The
  // old code awaited both together, so a slow upload made every single
  // photo capture feel stuck even though nothing about it actually needed
  // waiting on. `localId` is a client-only correlation key so the
  // background upload can patch originalPath onto the right photo once it
  // resolves, however `photos` has changed by then — stripped back off
  // before anything is actually submitted (see submit() below).
  async function addPhotosFromFiles(files, buildPhoto) {
    const toAdd = files.slice(0, MAX_ATTENDANCE_PHOTOS - photos.length);
    if (!toAdd.length) return;
    setBusy(true);
    const entries = [];
    for (const f of toAdd) {
      try {
        const photo = await buildPhoto(f);
        entries.push({ photo: { ...photo, localId: `${Date.now()}-${Math.random().toString(36).slice(2)}` }, file: f });
      } catch (err) { /* skip bad file */ }
    }
    setPhotos((p) => [...p, ...entries.map((e) => e.photo)]);
    setBusy(false);
    entries.forEach(({ photo, file }) => {
      const uploadPromise = uploadOriginalPhoto(job.id, file).then((originalPath) => {
        if (originalPath) {
          setPhotos((p) => p.map((ph) => (ph.localId === photo.localId ? { ...ph, originalPath } : ph)));
        }
        return originalPath;
      });
      pendingUploadsRef.current.set(photo.localId, uploadPromise);
      uploadPromise.finally(() => pendingUploadsRef.current.delete(photo.localId));
    });
  }

  // capture="environment" on this input forces the camera app open
  // directly, so anything arriving through it is a fresh, right-now photo
  // — watermarked with the current time and location to prove it.
  async function handleCameraFiles(e) {
    const files = Array.from(e.target.files || []);
    setBusy(true);
    const location = await getCurrentLocation();
    const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
    await addPhotosFromFiles(files, (f) => watermarkPhoto(f, job.jobNumber, location, locationName));
    e.target.value = "";
  }

  // No capture attribute here — this is the plain gallery picker. A
  // picked photo could be from any time or place, so it's left plain
  // rather than stamped with today's date and the patrolman's current
  // GPS position, which would misrepresent it as taken right now.
  async function handleGalleryFiles(e) {
    const files = Array.from(e.target.files || []);
    await addPhotosFromFiles(files, resizePhotoPlain);
    e.target.value = "";
  }

  // Acknowledging always requires an ETA first (see EtaModal) — this is
  // only ever called with one already confirmed.
  async function acknowledgeJob(eta) {
    const etaText = eta.label === "Other" ? eta.detail : eta.label;
    const updated = jobs.map((j) => (j.id === job.id ? {
      ...j,
      acknowledgedAt: new Date().toISOString(),
      eta,
      activityLog: [...(j.activityLog || []), logEntry(session, "Acknowledged", `ETA: ${etaText}`)],
    } : j));
    await persist(updated);
    setShowEtaModal(false);
    showToast(`Job acknowledged — ETA ${etaText} sent to control room.`);
  }

  async function markOnsite() {
    setActionBusy(true);
    const location = await getCurrentLocation();
    const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
    const updated = jobs.map((j) => (j.id === job.id ? {
      ...j,
      acknowledgedAt: j.acknowledgedAt || new Date().toISOString(),
      onsiteTime: new Date().toISOString(),
      onsiteLocation: location ? { lat: location.lat, lon: location.lon } : null,
      onsiteLocationName: locationName,
    } : j));
    await persist(updated);
    setActionBusy(false);
  }

  // Starts the next patrol pass — persists an onsite-only stub (no
  // offsite/outcome yet) right away, so a crash or lost signal right after
  // arriving still remembers this pass started. The outcome form below
  // then picks it up as currentPatrol and unlocks for this specific pass
  // (not the whole job — see readyForOutcome above).
  async function logPatrol() {
    if (currentPatrol) return; // a pass is already in progress — nothing new to start
    setActionBusy(true);
    const location = await getCurrentLocation();
    const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
    const nowIso = new Date().toISOString();
    const entry = {
      index: patrolsCompleted + 1,
      time: nowIso, // latestTouch (api/kv.js) uses this for its conflict-merge recency check
      onsiteTime: nowIso,
      onsiteLocation: location ? { lat: location.lat, lon: location.lon } : null,
      onsiteLocationName: locationName,
      offsiteTime: null,
    };
    const updated = jobs.map((j) => (j.id === job.id ? {
      ...j,
      acknowledgedAt: j.acknowledgedAt || nowIso,
      onsiteTime: j.onsiteTime || nowIso,
      patrolLogs: [...(j.patrolLogs || []), entry],
    } : j));
    await persist(updated);
    setActionBusy(false);
  }

  async function submit() {
    setActionBusy(true);
    setSubmitError(null);
    try {
      // A resubmission after "needs further action" isn't a new site visit
      // — it's a correction to what was already submitted — so it must not
      // re-stamp offsiteTime/offsiteLocation with right-now's GPS fix,
      // which would silently corrupt the original attendance/response-time
      // record everything else (SLA reporting, the PDF) relies on.
      const location = needsAction ? null : await getCurrentLocation();
      const locationName = location ? await reverseGeocode(location.lat, location.lon) : null;
      // A photo captured just before tapping submit may still have its
      // full-resolution original uploading in the background (see
      // addPhotosFromFiles) — waited out here and merged in directly from
      // the resolved promise rather than trusting `photos` state to have
      // caught up by itself, since nothing revisits this job's photos
      // once persistJobPhotos below has run to patch in one that resolves
      // a moment too late.
      const pending = photos.filter((p) => pendingUploadsRef.current.has(p.localId));
      const resolvedPaths = await Promise.all(pending.map((p) => pendingUploadsRef.current.get(p.localId)));
      const resolvedById = new Map(pending.map((p, i) => [p.localId, resolvedPaths[i]]));
      const photosToSave = photos.map(({ localId, originalPath, ...p }) => {
        const resolved = resolvedById.has(localId) ? resolvedById.get(localId) : originalPath;
        return resolved ? { ...p, originalPath: resolved } : p;
      });

      if (isRandomPatrol) {
        if (!currentPatrol) throw new Error("No patrol in progress to submit.");
        const offsiteTime = new Date().toISOString();
        const photoKey = `${job.id}:p${currentPatrol.index}`;
        // Saved under this pass's own key (see jobPhotos.js) before the job
        // record itself is touched — same ordering guarantee as a normal
        // job's submit() below: a patrol is never marked submitted pointing
        // at photos that failed to save.
        if (photosToSave.length > 0) await persistJobPhotos(photoKey, photosToSave);
        const finishedEntry = {
          ...currentPatrol,
          offsiteTime,
          offsiteLocation: location ? { lat: location.lat, lon: location.lon } : null,
          offsiteLocationName: locationName,
          outcomeNotes: outcome.trim(),
          docketNo: docketNo.trim(),
          photoCount: photosToSave.length,
        };
        const newPatrolLogs = patrolLogsArr.map((p) => (p.index === currentPatrol.index ? finishedEntry : p));
        const willCloseJob = newPatrolLogs.filter((p) => p.offsiteTime).length >= patrolsRequired;
        const updated = jobs.map((j) => (j.id === job.id ? {
          ...j,
          patrolLogs: newPatrolLogs,
          // Only the very last pass closes the whole job — every earlier
          // one leaves status "dispatched" so it stays on the board,
          // ready for the next pass whenever the patrolman comes back.
          ...(willCloseJob ? { status: "submitted", offsiteTime, offsiteLocation: finishedEntry.offsiteLocation, offsiteLocationName: locationName } : {}),
        } : j));
        await persist(updated, { throwOnError: true });
        clearJobDraft(photoKey);
        // Best-effort — this patrol's own backup email, distinguishable by
        // patrol number in the subject, fires right away rather than
        // waiting for every other pass to finish too.
        sendPatrolBackupEmail(job, finishedEntry, photosToSave, companyName, now, logoUrl, roster, []).catch(() => {});
        showToast(willCloseJob ? `Patrol ${finishedEntry.index} of ${patrolsRequired} submitted — job complete.` : `Patrol ${finishedEntry.index} of ${patrolsRequired} submitted.`);
        if (willCloseJob) onBack();
        return;
      }

      // Photos are saved to their own key first (see jobPhotos.js) — the job
      // record itself only carries the count, so the board's poll never has
      // to move photo bytes. Sequenced so a job is never marked submitted
      // with a photoCount pointing at photos that failed to save.
      if (photosToSave.length > 0) await persistJobPhotos(job.id, photosToSave);
      const updated = jobs.map((j) => (j.id === job.id ? {
        ...j,
        status: "submitted",
        outcomeNotes: outcome.trim(),
        docketNo: docketNo.trim(),
        photoCount: photos.length,
        ...(needsAction
          ? { activityLog: [...(j.activityLog || []), logEntry(session, "Resubmitted after further action", outcome.trim())] }
          : {
              offsiteTime: new Date().toISOString(),
              offsiteLocation: location ? { lat: location.lat, lon: location.lon } : null,
              offsiteLocationName: locationName,
            }),
      } : j));
      // throwOnError: this write must be confirmed before the local job
      // state is allowed to look "submitted" — otherwise the optimistic
      // default would flip it locally even on a failed write, and the
      // effect above would then delete the very draft meant to survive
      // that failure (see persistJobs's own comment for the full reason).
      await persist(updated, { throwOnError: true });
      clearJobDraft(job.id);
      onBack();
    } catch (err) {
      // Network drop mid-submit — the outcome text and photos are already
      // safe in the draft (see the effect above), so staying on this
      // screen costs nothing; leaving it would make the patrolman think
      // they need to redo the work they've already done.
      showToast("Couldn't save — check your connection and try again.", "error");
      setSubmitError("Not sent yet — your answer and photos are saved on this phone. Check your signal and tap the button again.");
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div>
      <button onClick={onBack} style={backBtn}><ArrowLeft size={13} /> Back to my jobs</button>
      <JobHeader job={job} />
      {job.status === "dispatched" && <div style={{ margin: "10px 0 4px" }}><JobUrgencyChip job={job} now={now} /></div>}

      <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
        <AddressRow address={job.address} />
        <DetailRow icon={AlertTriangle} label={descriptionFieldLabel(job, { short: true })} value={job.description} />
        <DetailRow icon={KeyRound} label="Key info" value={job.keyInfo} />
        <DetailRow icon={KeyRound} label="Alarm code" value={job.alarmCode} />
      </div>

      {isCancelled && (
        <div style={{ marginTop: 20, padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--breach)", fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}><Ban size={14} /> Job cancelled — stand down</div>
          {job.cancelReason && <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{job.cancelReason}</div>}
        </div>
      )}

      {!submitted && !isOnsite && !isCancelled && !job.acknowledgedAt && (
        <div style={{ marginTop: 20 }}>
          <SectionTitle icon={Bell} title="Acknowledge this job" small />
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 12 }}>
            Confirm your ETA to let control room know you've received this job and when you'll arrive.
          </div>
          <button onClick={() => setShowEtaModal(true)} style={{ ...primaryBtn, width: "100%", justifyContent: "center" }}>
            <CheckCircle2 size={14} /> Acknowledge — I've received this job
          </button>
        </div>
      )}

      {showEtaModal && <EtaModal onConfirm={acknowledgeJob} onClose={() => setShowEtaModal(false)} />}

      {!submitted && !isOnsite && !isCancelled && job.acknowledgedAt && (
        <div style={{ fontSize: 11.5, color: "var(--ok)", marginTop: 20, display: "flex", alignItems: "center", gap: 6 }}>
          <CheckCircle2 size={13} /> Acknowledged at {fmtTime(job.acknowledgedAt)}
          {job.eta && <> — ETA {job.eta.label === "Other" ? job.eta.detail : job.eta.label}</>}
        </div>
      )}

      {!submitted && !isOnsite && !isCancelled && !isRandomPatrol && (
        <div style={{ marginTop: 20 }}>
          <SectionTitle icon={MapPin} title="Arrived at site?" small />
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 12 }}>
            Mark onsite the moment you arrive — this records your response time and unlocks the outcome form.
          </div>
          <button onClick={markOnsite} disabled={actionBusy} style={{ ...primaryBtn, width: "100%", justifyContent: "center", opacity: actionBusy ? 0.6 : 1 }}>
            <MapPin size={14} /> {actionBusy ? "Getting your location…" : "Mark onsite"}
          </button>
        </div>
      )}

      {!submitted && !isCancelled && isRandomPatrol && !patrolsDone && !currentPatrol && (
        <div style={{ marginTop: 20 }}>
          <SectionTitle icon={RotateCcw} title="Random patrols" small />
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 12 }}>
            {patrolsCompleted} of {patrolsRequired} patrols completed{job.patrolWindowEnd ? ` — complete by ${fmtDateTime(job.patrolWindowEnd)}` : ""}. Log each patrol as soon as you arrive, then submit its outcome before you leave — control room sees your progress update immediately.
          </div>
          <button onClick={logPatrol} disabled={actionBusy} style={{ ...primaryBtn, width: "100%", justifyContent: "center", opacity: actionBusy ? 0.6 : 1 }}>
            <RotateCcw size={14} /> {actionBusy ? "Getting your location…" : `Log patrol ${patrolsCompleted + 1} of ${patrolsRequired}`}
          </button>
        </div>
      )}

      {!submitted && !isCancelled && readyForOutcome && (
        <div style={{ marginTop: 20 }}>
          {needsAction ? (
            <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", marginBottom: 14 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 4 }}>
                <AlertTriangle size={14} /> Control room needs more information
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text)" }}>{job.actionRequestText}</div>
              {job.actionRequestedByName && (
                <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 4 }}>
                  — {job.actionRequestedByName}{job.actionRequestedAt ? `, ${fmtDateTime(job.actionRequestedAt)}` : ""}
                </div>
              )}
            </div>
          ) : (
            <div style={{ fontSize: 11.5, color: "var(--ok)", marginBottom: 10 }}>
              {isRandomPatrol ? `Patrol ${currentPatrol?.index} of ${patrolsRequired} — onsite at ${fmtTime(currentPatrol?.onsiteTime)}` : `Onsite at ${fmtTime(job.onsiteTime)}`}
            </div>
          )}
          <SectionTitle icon={CheckCircle2} title={needsAction ? "Update outcome" : isRandomPatrol ? `Submit patrol ${currentPatrol?.index} of ${patrolsRequired}` : "Submit outcome"} small />
          {outcomePhrases?.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
              {outcomePhrases.map((p) => (
                <button key={p.id} onClick={() => applyPhrase(p.text)} title={p.text} style={{ padding: "5px 10px", borderRadius: 14, border: "1px solid var(--border)", background: "var(--panel)", color: "var(--text-dim)", fontSize: 11.5, cursor: "pointer", textAlign: "left" }}>
                  {p.name}
                </button>
              ))}
            </div>
          )}
          <UpperTextarea rows={4} value={outcome} onChange={setOutcome} placeholder="What did you find on attendance? e.g. Premises secure, false alarm — sensor fault suspected." style={{ ...selectStyle, resize: "vertical" }} />
          <Field label="Docket number (optional)">
            <input value={docketNo} onChange={(e) => setDocketNo(e.target.value)} placeholder="Your patrol docket / report number" style={selectStyle} />
          </Field>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            {photos.map((p, i) => (
              <div key={i} style={{ position: "relative" }}>
                <img src={p.dataUrl} alt="" style={{ width: 84, height: 84, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)" }} />
                <button onClick={() => setPhotos(photos.filter((_, idx) => idx !== i))} style={{ position: "absolute", top: -6, right: -6, background: "var(--breach)", border: "none", borderRadius: "50%", width: 18, height: 18, color: "#fff", cursor: "pointer" }}><X size={11} /></button>
              </div>
            ))}
            {photos.length < MAX_ATTENDANCE_PHOTOS && (
              <>
                <button onClick={() => cameraFileRef.current?.click()} disabled={busy} style={{ width: 84, height: 84, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel)", color: "var(--text-dim)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}>
                  <Camera size={17} /><span style={{ fontSize: 10 }}>{busy ? "…" : "Take photo"}</span>
                </button>
                <button onClick={() => galleryFileRef.current?.click()} disabled={busy} style={{ width: 84, height: 84, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel)", color: "var(--text-dim)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}>
                  <ImageIcon size={17} /><span style={{ fontSize: 10 }}>{busy ? "…" : "From gallery"}</span>
                </button>
              </>
            )}
            <input ref={cameraFileRef} type="file" accept="image/*" capture="environment" multiple hidden onChange={handleCameraFiles} />
            <input ref={galleryFileRef} type="file" accept="image/*" multiple hidden onChange={handleGalleryFiles} />
          </div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 6 }}>Photos taken with "Take photo" are timestamped and geo-tagged automatically. Photos added from the gallery are not.</div>
          {submitError && (
            <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginTop: 12, padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", color: "#B91C1C", fontSize: 12.5, fontWeight: 600 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} /> {submitError}
            </div>
          )}
          <button disabled={!outcome.trim() || actionBusy} onClick={submit} style={{ ...primaryBtn, width: "100%", marginTop: 16, justifyContent: "center", opacity: outcome.trim() && !actionBusy ? 1 : 0.4 }}>
            <Send size={14} /> {
              needsAction ? (actionBusy ? "Submitting…" : "Resubmit for review")
              : isRandomPatrol ? (actionBusy ? "Getting your location…" : `Submit patrol ${currentPatrol?.index}${currentPatrol?.index === patrolsRequired ? " — finish job" : ""}`)
              : (actionBusy ? "Getting your location…" : "Mark offsite & submit")
            }
          </button>
        </div>
      )}

      {submitted && isRandomPatrol && (
        <div style={{ marginTop: 20, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--ok)", fontSize: 12.5, fontWeight: 700 }}><CheckCircle2 size={14} /> All {patrolsRequired} patrols completed</div>
          {patrolLogsArr.map((p) => (
            <div key={p.index} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 3 }}>Patrol {p.index} of {patrolsRequired}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Onsite {fmtTime(p.onsiteTime)} — Offsite {p.offsiteTime ? fmtTime(p.offsiteTime) : "—"}</div>
              {p.docketNo && <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Docket: {p.docketNo}</div>}
              {p.outcomeNotes && <div style={{ fontSize: 12.5, marginTop: 4 }}>{p.outcomeNotes}</div>}
            </div>
          ))}
        </div>
      )}
      {submitted && !isRandomPatrol && (
        <div style={{ marginTop: 20, padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--ok)", fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}><CheckCircle2 size={14} /> Submitted — onsite {fmtTime(job.onsiteTime)}, offsite {fmtTime(job.offsiteTime)}</div>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{job.outcomeNotes}</div>
        </div>
      )}

      <JobChatPanel jobId={job.id} session={session} closed={job.status === "emailed" || isCancelled} />
    </div>
  );
}

function AddressRow({ address }) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <MapPin size={14} color="var(--text-dim)" style={{ marginTop: 2, flexShrink: 0 }} />
      <div>
        <div style={{ fontSize: 10.5, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4 }}>Address</div>
        <a href={mapsUrl(address)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--info)", textDecoration: "none" }}>
          {address} — open in Google Maps ↗
        </a>
      </div>
    </div>
  );
}

function DetailRow({ icon: Icon, label, value }) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <Icon size={14} color="var(--text-dim)" style={{ marginTop: 2, flexShrink: 0 }} />
      <div>
        <div style={{ fontSize: 10.5, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4 }}>{label}</div>
        <div>{value}</div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------
   PROVIDER VIEW — external provider companies dispatched jobs
   Control Room can't send to their own patrolmen (busy/unavailable)
---------------------------------------------------------------- */

function ProviderView({ session, jobs, persist, now, roster, companyName, logoUrl }) {
  const [selectedId, setSelectedId] = useState(null);
  const [showIncidentForm, setShowIncidentForm] = useState(false);
  const [subTab, setSubTab] = useState("jobs");
  const [myAccount, setMyAccount] = useState(null);
  useEffect(() => {
    listAccounts().then((accts) => setMyAccount(accts.find((a) => a.loginName === session.loginName && a.role === session.role) || null)).catch(() => {});
  }, [session.loginName, session.role]);
  const mine = jobs.filter((j) => j.assigneeId === session.id && j.status !== "scheduled").sort((a, b) => new Date(b.dispatchTime) - new Date(a.dispatchTime));
  const selected = mine.find((j) => j.id === selectedId);

  if (selected) {
    return <div style={{ padding: 20, maxWidth: 520 }}><JobDetailProvider job={selected} jobs={jobs} session={session} persist={persist} now={now} roster={roster} companyName={companyName} logoUrl={logoUrl} onBack={() => setSelectedId(null)} /></div>;
  }

  return (
    <div style={{ padding: 20 }}>
      <StandDownNotices jobs={jobs} session={session} persist={persist} />
      <JobAlertsBanner />
      {myAccount && missingDocumentTypes(myAccount).length > 0 && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginBottom: 12, padding: "8px 12px", borderRadius: 8, border: "1px solid var(--warn)", background: "#FFFBEB", color: "#92400E", fontSize: 11.5 }}>
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
          Missing document{missingDocumentTypes(myAccount).length === 1 ? "" : "s"}: {missingDocumentTypes(myAccount).join(", ")} — upload from My Profile when you can.
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        {[["jobs", "My Jobs"], ["schedule", "My Schedule"], ["run", "My Run"], ["profile", "My Profile"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setSubTab(id)}
            style={{
              padding: "7px 14px", borderRadius: 999, border: `1px solid ${subTab === id ? "var(--navy)" : "var(--border)"}`,
              background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)",
              fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "jobs" && (
        <>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <SectionTitle icon={Truck} title="My jobs" />
            <button onClick={() => setShowIncidentForm(true)} style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)66" }}>
              <AlertTriangle size={14} /> Report incident
            </button>
          </div>
          {mine.length === 0 ? (
            <Empty text="No jobs dispatched to you yet. New jobs will alert this device the moment control room sends one." />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 520 }}>
              {mine.map((j) => <JobCard key={j.id} job={j} now={now} onClick={() => setSelectedId(j.id)} roster={[]} hideMonitoring />)}
            </div>
          )}
        </>
      )}
      {subTab === "schedule" && <PatrolShiftsView />}
      {subTab === "run" && <MyRunView />}
      {subTab === "profile" && (myAccount ? <MyProfileView session={session} account={myAccount} setAccount={setMyAccount} /> : <Empty text="Loading…" />)}
      {showIncidentForm && <IncidentReportModal session={session} onClose={() => setShowIncidentForm(false)} />}
    </div>
  );
}

function JobDetailProvider({ job, jobs, session, persist, now, onBack, roster, companyName, logoUrl }) {
  const isCancelled = job.status === "cancelled";
  // Same "sent back for correction" semantics as JobDetailPatrolman — see
  // that component's own comment.
  const needsAction = job.status === "needsAction";
  const submitted = job.status !== "dispatched" && !needsAction && !isCancelled;
  const isRandomPatrol = job.jobType === "randomPatrol";
  const patrolLogsArr = job.patrolLogs || [];
  const { completed: patrolsCompleted, required: patrolsRequired } = patrolProgress(job);
  const patrolsDone = isRandomPatrol && patrolsRequired > 0 && patrolsCompleted >= patrolsRequired;
  // Unlike the patrolman app (which marks "onsite" the moment it's typed,
  // then submits an outcome separately), a provider has no GPS and always
  // reports both times after the fact in one go — so there's no
  // in-progress "currentPatrol" stub here, just a running count of how
  // many passes are done and which index the next submission becomes.
  const nextPatrolIndex = patrolsCompleted + 1;
  const draftKey = isRandomPatrol ? (patrolsDone ? null : `${job.id}:p${nextPatrolIndex}`) : job.id;
  const initialDraft = !submitted && !isCancelled && draftKey ? loadJobDraft(draftKey) : null;
  const [outcome, setOutcome] = useState(initialDraft?.outcome ?? (isRandomPatrol ? "" : job.outcomeNotes ?? ""));
  const [docketNo, setDocketNo] = useState(initialDraft?.docketNo ?? (isRandomPatrol ? "" : job.docketNo ?? ""));
  const [photos, setPhotos] = useState(initialDraft?.photos ?? []);
  // No GPS here — the provider isn't physically onsite, so both times are
  // whatever their own patrol reports back, typed in by hand.
  const [onsiteInput, setOnsiteInput] = useState(initialDraft?.onsiteInput ?? (isRandomPatrol ? "" : (job.onsiteTime ? toLocalInputValue(job.onsiteTime) : "")));
  const [offsiteInput, setOffsiteInput] = useState(initialDraft?.offsiteInput ?? (isRandomPatrol ? "" : (job.offsiteTime ? toLocalInputValue(job.offsiteTime) : "")));
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [showEtaModal, setShowEtaModal] = useState(false);
  const fileRef = useRef(null);
  const pendingUploadsRef = useRef(new Map());
  const showToast = useToast();

  useEffect(() => {
    if (!isRandomPatrol && job.photoCount > 0) fetchJobPhotos(job.id).then(setPhotos);
  }, [job.id, job.photoCount, isRandomPatrol]);

  // Resets the outcome form once a pass is submitted — nextPatrolIndex
  // (and so draftKey) moves on the moment job.patrolLogs grows, same
  // pattern as JobDetailPatrolman's own reset effect.
  useEffect(() => {
    if (!isRandomPatrol) return;
    const draft = draftKey ? loadJobDraft(draftKey) : null;
    setOutcome(draft?.outcome ?? "");
    setDocketNo(draft?.docketNo ?? "");
    setPhotos(draft?.photos ?? []);
    setOnsiteInput(draft?.onsiteInput ?? "");
    setOffsiteInput(draft?.offsiteInput ?? "");
    setSubmitError(null);
    // eslint-disable-next-line
  }, [draftKey, isRandomPatrol]);

  useEffect(() => {
    if (isRandomPatrol) {
      if (!draftKey) return;
      const t = setTimeout(() => saveJobDraft(draftKey, { outcome, docketNo, photos, onsiteInput, offsiteInput }), 400);
      return () => clearTimeout(t);
    }
    if (submitted || isCancelled) {
      clearJobDraft(job.id);
      return;
    }
    const t = setTimeout(() => saveJobDraft(job.id, { outcome, docketNo, photos, onsiteInput, offsiteInput }), 400);
    return () => clearTimeout(t);
  }, [job.id, draftKey, isRandomPatrol, submitted, isCancelled, outcome, docketNo, photos, onsiteInput, offsiteInput]);

  // Plain file picker only — these are photos already taken by the
  // provider's own patrol and relayed back, not a fresh live capture, so
  // there's nothing here to watermark with this device's time/location.
  async function addPhotosFromFiles(files) {
    const toAdd = files.slice(0, MAX_ATTENDANCE_PHOTOS - photos.length);
    if (!toAdd.length) return;
    setBusy(true);
    const entries = [];
    for (const f of toAdd) {
      try {
        const photo = await resizePhotoPlain(f);
        entries.push({ photo: { ...photo, localId: `${Date.now()}-${Math.random().toString(36).slice(2)}` }, file: f });
      } catch (err) { /* skip bad file */ }
    }
    setPhotos((p) => [...p, ...entries.map((e) => e.photo)]);
    setBusy(false);
    entries.forEach(({ photo, file }) => {
      const uploadPromise = uploadOriginalPhoto(job.id, file).then((originalPath) => {
        if (originalPath) setPhotos((p) => p.map((ph) => (ph.localId === photo.localId ? { ...ph, originalPath } : ph)));
        return originalPath;
      });
      pendingUploadsRef.current.set(photo.localId, uploadPromise);
      uploadPromise.finally(() => pendingUploadsRef.current.delete(photo.localId));
    });
  }

  async function handleFiles(e) {
    const files = Array.from(e.target.files || []);
    await addPhotosFromFiles(files);
    e.target.value = "";
  }

  async function acknowledgeJob(eta) {
    const etaText = eta.label === "Other" ? eta.detail : eta.label;
    const updated = jobs.map((j) => (j.id === job.id ? {
      ...j,
      acknowledgedAt: new Date().toISOString(),
      eta,
      activityLog: [...(j.activityLog || []), logEntry(session, "Acknowledged", `ETA: ${etaText}`)],
    } : j));
    await persist(updated);
    setShowEtaModal(false);
    showToast(`Job acknowledged — ETA ${etaText} sent to control room.`);
  }

  const canSubmit = outcome.trim() && onsiteInput && offsiteInput;

  async function submit() {
    if (!canSubmit) return;
    setActionBusy(true);
    setSubmitError(null);
    try {
      const pending = photos.filter((p) => pendingUploadsRef.current.has(p.localId));
      const resolvedPaths = await Promise.all(pending.map((p) => pendingUploadsRef.current.get(p.localId)));
      const resolvedById = new Map(pending.map((p, i) => [p.localId, resolvedPaths[i]]));
      const photosToSave = photos.map(({ localId, originalPath, ...p }) => {
        const resolved = resolvedById.has(localId) ? resolvedById.get(localId) : originalPath;
        return resolved ? { ...p, originalPath: resolved } : p;
      });

      if (isRandomPatrol) {
        const onsiteTime = fromLocalInputValue(onsiteInput);
        const offsiteTime = fromLocalInputValue(offsiteInput);
        const photoKey = `${job.id}:p${nextPatrolIndex}`;
        // A provider reports both times at once, so (unlike the patrolman
        // app) there's no earlier onsite-only stub to find and finish —
        // this pass is created and completed in the same submission.
        if (photosToSave.length > 0) await persistJobPhotos(photoKey, photosToSave);
        const finishedEntry = { index: nextPatrolIndex, onsiteTime, offsiteTime, outcomeNotes: outcome.trim(), docketNo: docketNo.trim(), photoCount: photosToSave.length };
        const newPatrolLogs = [...patrolLogsArr, finishedEntry];
        const willCloseJob = newPatrolLogs.filter((p) => p.offsiteTime).length >= patrolsRequired;
        const updated = jobs.map((j) => (j.id === job.id ? {
          ...j,
          patrolLogs: newPatrolLogs,
          ...(willCloseJob ? { status: "submitted", offsiteTime } : {}),
        } : j));
        await persist(updated, { throwOnError: true });
        clearJobDraft(photoKey);
        sendPatrolBackupEmail(job, finishedEntry, photosToSave, companyName, now, logoUrl, roster, []).catch(() => {});
        showToast(willCloseJob ? `Patrol ${finishedEntry.index} of ${patrolsRequired} submitted — job complete.` : `Patrol ${finishedEntry.index} of ${patrolsRequired} submitted.`);
        if (willCloseJob) onBack();
        return;
      }

      if (photosToSave.length > 0) await persistJobPhotos(job.id, photosToSave);
      const updated = jobs.map((j) => (j.id === job.id ? {
        ...j,
        status: "submitted",
        outcomeNotes: outcome.trim(),
        docketNo: docketNo.trim(),
        photoCount: photos.length,
        onsiteTime: fromLocalInputValue(onsiteInput),
        offsiteTime: fromLocalInputValue(offsiteInput),
        ...(needsAction
          ? { activityLog: [...(j.activityLog || []), logEntry(session, "Resubmitted after further action", outcome.trim())] }
          : {}),
      } : j));
      await persist(updated, { throwOnError: true });
      clearJobDraft(job.id);
      onBack();
    } catch (err) {
      showToast("Couldn't save — check your connection and try again.", "error");
      setSubmitError("Not sent yet — your answer and photos are saved on this device. Check your signal and tap the button again.");
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div>
      <button onClick={onBack} style={backBtn}><ArrowLeft size={13} /> Back to my jobs</button>
      <JobHeader job={job} />
      {job.status === "dispatched" && <div style={{ margin: "10px 0 4px" }}><JobUrgencyChip job={job} now={now} /></div>}

      <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 10, fontSize: 13 }}>
        <AddressRow address={job.address} />
        <DetailRow icon={AlertTriangle} label={descriptionFieldLabel(job, { short: true })} value={job.description} />
        <DetailRow icon={KeyRound} label="Key info" value={job.keyInfo} />
        <DetailRow icon={KeyRound} label="Alarm code" value={job.alarmCode} />
      </div>

      {isCancelled && (
        <div style={{ marginTop: 20, padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--breach)", fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}><Ban size={14} /> Job cancelled — stand down</div>
          {job.cancelReason && <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{job.cancelReason}</div>}
        </div>
      )}

      {!submitted && !isCancelled && !job.acknowledgedAt && (
        <div style={{ marginTop: 20 }}>
          <SectionTitle icon={Bell} title="Acknowledge this job" small />
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 12 }}>
            Confirm your ETA to let control room know you've received this job and when your patrol will arrive.
          </div>
          <button onClick={() => setShowEtaModal(true)} style={{ ...primaryBtn, width: "100%", justifyContent: "center" }}>
            <CheckCircle2 size={14} /> Acknowledge — we've received this job
          </button>
        </div>
      )}

      {showEtaModal && <EtaModal onConfirm={acknowledgeJob} onClose={() => setShowEtaModal(false)} />}

      {!submitted && !isCancelled && job.acknowledgedAt && (
        <div style={{ fontSize: 11.5, color: "var(--ok)", marginTop: 20, display: "flex", alignItems: "center", gap: 6 }}>
          <CheckCircle2 size={13} /> Acknowledged at {fmtTime(job.acknowledgedAt)}
          {job.eta && <> — ETA {job.eta.label === "Other" ? job.eta.detail : job.eta.label}</>}
        </div>
      )}

      {!submitted && !isCancelled && job.acknowledgedAt && !patrolsDone && (
        <div style={{ marginTop: 20 }}>
          {needsAction && (
            <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", marginBottom: 14 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, color: "#B91C1C", fontWeight: 700, fontSize: 12.5, marginBottom: 4 }}>
                <AlertTriangle size={14} /> Control room needs more information
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text)" }}>{job.actionRequestText}</div>
              {job.actionRequestedByName && (
                <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 4 }}>
                  — {job.actionRequestedByName}{job.actionRequestedAt ? `, ${fmtDateTime(job.actionRequestedAt)}` : ""}
                </div>
              )}
            </div>
          )}
          {isRandomPatrol && (
            <div style={{ fontSize: 11.5, color: "var(--ok)", marginBottom: 10 }}>
              {patrolsCompleted} of {patrolsRequired} patrols completed{job.patrolWindowEnd ? ` — complete by ${fmtDateTime(job.patrolWindowEnd)}` : ""}
            </div>
          )}
          <SectionTitle icon={CheckCircle2} title={needsAction ? "Update outcome" : isRandomPatrol ? `Submit patrol ${nextPatrolIndex} of ${patrolsRequired}` : "Submit outcome"} small />
          <Field label="Onsite time">
            <input type="datetime-local" value={onsiteInput} onChange={(e) => setOnsiteInput(e.target.value)} style={selectStyle} />
          </Field>
          <Field label="Offsite time">
            <input type="datetime-local" value={offsiteInput} onChange={(e) => setOffsiteInput(e.target.value)} style={selectStyle} />
          </Field>
          <UpperTextarea rows={4} value={outcome} onChange={setOutcome} placeholder="What did your patrol find on attendance? e.g. Premises secure, false alarm — sensor fault suspected." style={{ ...selectStyle, resize: "vertical" }} />
          <Field label="Docket number (optional)">
            <input value={docketNo} onChange={(e) => setDocketNo(e.target.value)} placeholder="Your patrol's docket / report number" style={selectStyle} />
          </Field>
          <div style={{ fontSize: 12, color: "var(--warn)", fontWeight: 600, marginBottom: 8 }}>Please upload timestamp photos.</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {photos.map((p, i) => (
              <div key={i} style={{ position: "relative" }}>
                <img src={p.dataUrl} alt="" style={{ width: 84, height: 84, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)" }} />
                <button onClick={() => setPhotos(photos.filter((_, idx) => idx !== i))} style={{ position: "absolute", top: -6, right: -6, background: "var(--breach)", border: "none", borderRadius: "50%", width: 18, height: 18, color: "#fff", cursor: "pointer" }}><X size={11} /></button>
              </div>
            ))}
            {photos.length < MAX_ATTENDANCE_PHOTOS && (
              <button onClick={() => fileRef.current?.click()} disabled={busy} style={{ width: 84, height: 84, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel)", color: "var(--text-dim)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}>
                <ImageIcon size={17} /><span style={{ fontSize: 10 }}>{busy ? "…" : "Add photos"}</span>
              </button>
            )}
            <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={handleFiles} />
          </div>
          {submitError && (
            <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginTop: 12, padding: 12, borderRadius: 8, border: "1px solid var(--breach)", background: "#FEF2F2", color: "#B91C1C", fontSize: 12.5, fontWeight: 600 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} /> {submitError}
            </div>
          )}
          <button disabled={!canSubmit || actionBusy} onClick={submit} style={{ ...primaryBtn, width: "100%", marginTop: 16, justifyContent: "center", opacity: canSubmit && !actionBusy ? 1 : 0.4 }}>
            <Send size={14} /> {
              needsAction ? (actionBusy ? "Submitting…" : "Resubmit for review")
              : isRandomPatrol ? (actionBusy ? "Submitting…" : `Submit patrol ${nextPatrolIndex}${nextPatrolIndex === patrolsRequired ? " — finish job" : ""}`)
              : (actionBusy ? "Submitting…" : "Submit")
            }
          </button>
        </div>
      )}

      {submitted && isRandomPatrol && (
        <div style={{ marginTop: 20, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--ok)", fontSize: 12.5, fontWeight: 700 }}><CheckCircle2 size={14} /> All {patrolsRequired} patrols completed</div>
          {patrolLogsArr.map((p) => (
            <div key={p.index} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 3 }}>Patrol {p.index} of {patrolsRequired}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Onsite {fmtTime(p.onsiteTime)} — Offsite {p.offsiteTime ? fmtTime(p.offsiteTime) : "—"}</div>
              {p.docketNo && <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Docket: {p.docketNo}</div>}
              {p.outcomeNotes && <div style={{ fontSize: 12.5, marginTop: 4 }}>{p.outcomeNotes}</div>}
            </div>
          ))}
        </div>
      )}
      {submitted && !isRandomPatrol && (
        <div style={{ marginTop: 20, padding: 14, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--ok)", fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}><CheckCircle2 size={14} /> Submitted — onsite {fmtTime(job.onsiteTime)}, offsite {fmtTime(job.offsiteTime)}</div>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{job.outcomeNotes}</div>
        </div>
      )}

      <JobChatPanel jobId={job.id} session={session} closed={job.status === "emailed" || isCancelled} />
    </div>
  );
}

/* ---------------------------------------------------------------
   MANAGER VIEW — create & manage logins
---------------------------------------------------------------- */

function ManagerView({ session, accounts, setAccounts, zones, persistZones, sites, persistSites, runSheets, persistRunSheets, zoneAreas, persistZoneAreas, permanentPatrolSites, persistPermanentPatrolSites, runStartPoints, persistRunStartPoints, payRateTemplates, persistPayRateTemplates, payRateRules, persistPayRateRules, incidentTemplates, persistIncidentTemplates, publishedWeeks, persistPublishedWeeks, payAdjustments, persistPayAdjustments, payPeriodStatus, persistPayPeriodStatus, roster, persistRoster, outcomePhrases, persistOutcomePhrases, monitoringCompanies, persistMonitoringCompanies, bureaus, persistBureaus, responseRate, persistResponseRate, bureauRates, persistBureauRates, monitoringRates, persistMonitoringRates, publicHolidays, persistPublicHolidays, logoUrl, persistLogo, companyName, persistCompanyName, jobs, persistJobs, now }) {
  const showConfirm = useConfirm();
  const showToast = useToast();

  function handleResetJobs() {
    showConfirm(
      `Delete all ${jobs.length} job${jobs.length === 1 ? "" : "s"} on the live board, plus the entire closed-job archive and every attendance photo? This clears job history for every login — Control Room and patrolmen start from scratch. This can't be undone.`,
      async () => {
        // Bulk delete-by-prefix on the server — no enumeration needed
        // first, so this stays safe regardless of how large the archive
        // has grown (see jobArchive.js / resetArchiveAndPhotos).
        await resetArchiveAndPhotos();
        await persistJobs([]);
        showToast("All jobs cleared — starting fresh.");
      }
    );
  }

  // isDanLogin(session) picks the new sidebar Control Room shell for this
  // one login only; every other manager login gets ManagerClassicTools —
  // the exact same screen this component always rendered, byte-for-byte,
  // just moved into its own function below.
  return (
    <ManagerClassicOrNew
      session={session} accounts={accounts} setAccounts={setAccounts} zones={zones} persistZones={persistZones}
      sites={sites} persistSites={persistSites} runSheets={runSheets} persistRunSheets={persistRunSheets}
      zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas} permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites}
      runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints}
      payRateTemplates={payRateTemplates} persistPayRateTemplates={persistPayRateTemplates}
      payRateRules={payRateRules} persistPayRateRules={persistPayRateRules}
      incidentTemplates={incidentTemplates} persistIncidentTemplates={persistIncidentTemplates}
      publishedWeeks={publishedWeeks} persistPublishedWeeks={persistPublishedWeeks}
      payAdjustments={payAdjustments} persistPayAdjustments={persistPayAdjustments}
      payPeriodStatus={payPeriodStatus} persistPayPeriodStatus={persistPayPeriodStatus}
      roster={roster} persistRoster={persistRoster} outcomePhrases={outcomePhrases} persistOutcomePhrases={persistOutcomePhrases}
      monitoringCompanies={monitoringCompanies} persistMonitoringCompanies={persistMonitoringCompanies} bureaus={bureaus} persistBureaus={persistBureaus}
      responseRate={responseRate} persistResponseRate={persistResponseRate} bureauRates={bureauRates} persistBureauRates={persistBureauRates}
      monitoringRates={monitoringRates} persistMonitoringRates={persistMonitoringRates} publicHolidays={publicHolidays} persistPublicHolidays={persistPublicHolidays}
      logoUrl={logoUrl} persistLogo={persistLogo} companyName={companyName} persistCompanyName={persistCompanyName}
      jobs={jobs} persistJobs={persistJobs} now={now} onResetJobs={handleResetJobs}
    />
  );
}

// ---- Dan-only Control Room pilot: a redesigned sidebar interface replacing
// the classic TopNav for this one login only (see isDanLogin above — gated
// the exact same way as the Patrol Sites/Run Sheets pilot). Nothing here
// changes what any other manager login sees or how any existing component
// behaves; this is a new, separate render branch in ManagerClassicOrNew
// below that reuses the same already-shipped components (Board,
// NewJobForm, JobDetailOperator, RosterView, Logs, AccountsManager,
// PatrolOpsManager, SitesManager) rather than duplicating their logic.
// Dashboard/Incident/Staff-licenses are previews only — see each
// component's own comment for exactly what's real vs. not yet built.
const CONTROL_ROOM_NAV = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "schedule", label: "Schedule", icon: CalendarDays },
  { id: "dispatch", label: "Dispatch Board", icon: ShieldAlert },
  { id: "notices", label: "Notices", icon: Megaphone },
  { id: "sites", label: "Permanent Patrol Sites", icon: MapPin },
  { id: "reports", label: "Reports", icon: BarChart3 },
  { id: "incident", label: "Incident", icon: AlertTriangle },
  { id: "timesheets", label: "Timesheets", icon: CalendarDays },
  { id: "payrates", label: "Pay Rates", icon: DollarSign },
  { id: "paysheets", label: "Pay Sheets", icon: CreditCard },
  { id: "staff", label: "Staff", icon: Users },
];

function ManagerClassicOrNew(props) {
  const isDan = isDanLogin(props.session);
  return isDan ? <ControlRoomShell {...props} /> : <ManagerClassicTools {...props} />;
}

function ManagerClassicTools({ session, accounts, setAccounts, zones, persistZones, sites, persistSites, runSheets, persistRunSheets, zoneAreas, persistZoneAreas, permanentPatrolSites, persistPermanentPatrolSites, runStartPoints, persistRunStartPoints, roster, persistRoster, outcomePhrases, persistOutcomePhrases, monitoringCompanies, persistMonitoringCompanies, bureaus, persistBureaus, responseRate, persistResponseRate, bureauRates, persistBureauRates, monitoringRates, persistMonitoringRates, publicHolidays, persistPublicHolidays, logoUrl, persistLogo, companyName, persistCompanyName, jobs, now, onResetJobs }) {
  const [tab, setTab] = useState("accounts");
  const isDan = isDanLogin(session);
  return (
    <div>
      <TopNav
        activeTab={tab}
        onSelect={setTab}
        tabs={[
          { id: "accounts", label: "Manage logins", icon: Users },
          { id: "sites", label: "Sites & runs", icon: MapPin },
          { id: "roster", label: "Roster", icon: CalendarDays },
          { id: "phrases", label: "Standard Phrases", icon: FileText },
          { id: "clients", label: "Monitoring & Bureau", icon: Building2 },
          { id: "logs", label: "Logs & analysis", icon: BarChart3 },
        ]}
      />
      <div style={{ padding: 20, maxWidth: 1180, margin: "0 auto" }}>
        {isDan && (
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 14 }}>
            <button onClick={onResetJobs} title="Delete every job so the app starts fresh — visible only to this login" style={{ display: "flex", alignItems: "center", gap: 7, padding: "7px 12px", borderRadius: 7, border: "1px solid var(--breach)", cursor: "pointer", fontSize: 12, fontWeight: 600, background: "transparent", color: "var(--breach)" }}>
              <Trash2 size={14} /> Reset test data
            </button>
          </div>
        )}
        {tab === "accounts" && <AccountsManager accounts={accounts} setAccounts={setAccounts} zones={zones} session={session} logoUrl={logoUrl} persistLogo={persistLogo} companyName={companyName} persistCompanyName={persistCompanyName} />}
        {tab === "phrases" && <OutcomePhrasesEditor outcomePhrases={outcomePhrases} persistOutcomePhrases={persistOutcomePhrases} />}
        {tab === "clients" && <ClientListsManager monitoringCompanies={monitoringCompanies} persistMonitoringCompanies={persistMonitoringCompanies} bureaus={bureaus} persistBureaus={persistBureaus} responseRate={responseRate} persistResponseRate={persistResponseRate} bureauRates={bureauRates} persistBureauRates={persistBureauRates} monitoringRates={monitoringRates} persistMonitoringRates={persistMonitoringRates} />}
        {tab === "sites" && <SitesManager roster={roster} zones={zones} persistZones={persistZones} sites={sites} persistSites={persistSites} accounts={accounts} setAccounts={setAccounts} session={session} runSheets={runSheets} persistRunSheets={persistRunSheets} zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas} permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites} runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints} />}
        {tab === "roster" && <RosterView zones={zones} accounts={accounts} roster={roster} persistRoster={persistRoster} publicHolidays={publicHolidays} persistPublicHolidays={persistPublicHolidays} />}
        {tab === "logs" && <Logs jobs={jobs.filter((j) => j.status !== "scheduled")} now={now} role="manager" companyName={companyName} logoUrl={logoUrl} roster={roster} responseRate={responseRate} bureauRates={bureauRates} monitoringRates={monitoringRates} />}
      </div>
    </div>
  );
}

// The new sidebar shell. "Classic Tools" (bottom of the sidebar, below the
// divider) is the entire old ManagerClassicTools screen above, unchanged —
// so nothing Dan could do before is unreachable now, it's just not the
// default view any more.
function ControlRoomShell(props) {
  const { session, accounts, setAccounts, zones, sites, persistSites, roster, persistRoster, companyName, logoUrl, now, jobs, persistJobs, onResetJobs, zoneAreas, persistZoneAreas, permanentPatrolSites, persistPermanentPatrolSites, runStartPoints, persistRunStartPoints, payRateTemplates, persistPayRateTemplates, payRateRules, persistPayRateRules, incidentTemplates, persistIncidentTemplates, publishedWeeks, persistPublishedWeeks, payAdjustments, persistPayAdjustments, payPeriodStatus, persistPayPeriodStatus, runSheets, persistRunSheets, publicHolidays, persistPublicHolidays, monitoringCompanies, bureaus, responseRate, bureauRates, monitoringRates } = props;
  const [tab, setTab] = useState("dashboard");
  const patrolmen = accounts.filter((a) => a.role === "patrolman");
  const providers = accounts.filter((a) => a.role === "provider");

  return (
    // #root itself is capped at max-width:880px and centered (index.html) —
    // fine for the classic app's narrow forms/lists, but this sidebar
    // layout needs the full viewport, so it breaks out the same way the
    // navy TopNav header already does (see fullBleedStyle's own comment).
    <div style={{ ...fullBleedStyle, display: "flex", minHeight: "100vh" }}>
      <div style={{ width: 230, flexShrink: 0, background: "var(--navy)", color: "#fff", display: "flex", flexDirection: "column", padding: "18px 12px" }}>
        <div style={{ padding: "6px 10px 18px", fontSize: 13, fontWeight: 700, color: "#fff" }}>Control Room</div>
        {CONTROL_ROOM_NAV.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              display: "flex", alignItems: "center", gap: 10, padding: "9px 10px", borderRadius: 8, marginBottom: 2,
              background: tab === t.id ? "var(--navy-dim)" : "transparent",
              border: "none", color: tab === t.id ? "#fff" : "#9FB0CB", cursor: "pointer",
              fontSize: 12.5, fontWeight: 600, textAlign: "left",
            }}
          >
            <t.icon size={15} color={tab === t.id ? "var(--accent)" : "currentColor"} /> {t.label}
          </button>
        ))}
        <div style={{ borderTop: "1px solid rgba(255,255,255,0.12)", marginTop: 10, paddingTop: 10 }}>
          <button
            onClick={() => setTab("classic")}
            style={{
              display: "flex", alignItems: "center", gap: 10, padding: "9px 10px", borderRadius: 8, width: "100%",
              background: tab === "classic" ? "var(--navy-dim)" : "transparent",
              border: "none", color: tab === "classic" ? "#fff" : "#9FB0CB", cursor: "pointer",
              fontSize: 12.5, fontWeight: 600, textAlign: "left",
            }}
          >
            <Settings size={15} color={tab === "classic" ? "var(--accent)" : "currentColor"} /> Classic Tools
          </button>
        </div>
        <div style={{ marginTop: "auto", paddingTop: 14, fontSize: 10.5, lineHeight: 1.5, color: "#7B8CA8" }}>
          Visible only to this login. Every other Control Room / manager login is unaffected.
        </div>
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid var(--border)", background: "var(--panel)" }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>
            {tab === "classic" ? "Classic Tools" : CONTROL_ROOM_NAV.find((t) => t.id === tab)?.label}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <span style={{ fontFamily: "var(--mono)", fontSize: 12.5, color: "var(--text-dim)" }}>
              {new Date(now).toLocaleTimeString("en-AU", { hour12: false })}
            </span>
          </div>
        </div>
        <NoticeTicker />

        <div style={{ padding: 20 }}>
          {tab === "notices" && <ControlRoomNoticesManager />}
          {tab === "dashboard" && <ControlRoomDashboard jobs={jobs} onNavigate={setTab} />}
          {tab === "schedule" && (
            <ControlRoomSchedulePreview
              permanentPatrolSites={permanentPatrolSites} roster={roster} persistRoster={persistRoster} accounts={accounts} zones={zones}
              publishedWeeks={publishedWeeks} persistPublishedWeeks={persistPublishedWeeks}
            />
          )}
          {tab === "dispatch" && (
            <ControlRoomDispatchBoard
              jobs={jobs} persist={persistJobs} roster={roster} sites={sites} persistSites={persistSites} zones={zones}
              patrolmen={patrolmen} providers={providers} session={session} now={now} companyName={companyName} logoUrl={logoUrl}
              monitoringCompanies={monitoringCompanies} bureaus={bureaus}
            />
          )}
          {tab === "sites" && (
            <PatrolOpsManager
              zones={zones} accounts={accounts}
              zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas}
              permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites}
              runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints}
              runSheets={runSheets} persistRunSheets={persistRunSheets} roster={roster}
            />
          )}
          {tab === "reports" && (
            <ControlRoomReports
              jobs={jobs} persist={persistJobs} now={now} companyName={companyName} logoUrl={logoUrl} roster={roster}
              patrolmen={patrolmen} providers={providers} session={session}
              responseRate={responseRate} bureauRates={bureauRates} monitoringRates={monitoringRates}
            />
          )}
          {tab === "incident" && (
            <ControlRoomIncidentManager
              incidentTemplates={incidentTemplates}
              persistIncidentTemplates={persistIncidentTemplates}
              permanentPatrolSites={permanentPatrolSites}
            />
          )}
          {tab === "timesheets" && (
            <ControlRoomTimesheets accounts={accounts} zones={zones} payRateTemplates={payRateTemplates} payRateRules={payRateRules} publicHolidays={publicHolidays} />
          )}
          {tab === "payrates" && (
            <ControlRoomPayRates
              accounts={accounts} zones={zones}
              payRateTemplates={payRateTemplates} persistPayRateTemplates={persistPayRateTemplates}
              payRateRules={payRateRules} persistPayRateRules={persistPayRateRules}
            />
          )}
          {tab === "paysheets" && (
            <ControlRoomPaySheets
              accounts={accounts} setAccounts={setAccounts}
              payAdjustments={payAdjustments} persistPayAdjustments={persistPayAdjustments}
              payPeriodStatus={payPeriodStatus} persistPayPeriodStatus={persistPayPeriodStatus}
            />
          )}
          {tab === "staff" && (
            <ControlRoomStaff accounts={accounts} setAccounts={setAccounts} zones={zones} session={session} logoUrl={logoUrl} persistLogo={props.persistLogo} companyName={companyName} persistCompanyName={props.persistCompanyName} />
          )}
          {tab === "classic" && (
            <ManagerClassicTools {...props} />
          )}
        </div>
      </div>
    </div>
  );
}

// Fortnightly pay periods anchored to an arbitrary fixed Monday — not
// configurable, since nothing asked for a specific alignment; Prev/Next
// navigation is all that's needed to reach any period.
// Dan-only — create rostered shifts at Permanent Patrol Sites and review
// the resulting timesheets (rostered vs. clocked vs. patrolman-suggested
// times), modeled on Guard Platform's own three-way split. See
// api/patrol-shifts.js for the real mechanics (geofence-validated
// clock-in, audit trail of every attempt).
// Mirrors Guard Platform's rate_templates/rate_template_lines +
// rate_rules split (see api/_lib/payRates.js for how a template's lines
// are applied and a rule resolved): Templates define $/hour tiers by day
// of week, time of day and public holidays; Rules assign a template to
// a guard and/or a run.
function ControlRoomPayRates({ accounts, zones, payRateTemplates, persistPayRateTemplates, payRateRules, persistPayRateRules }) {
  const [subTab, setSubTab] = useState("templates");
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
        {[["templates", "Rate Templates"], ["rules", "Rate Rules"]].map(([id, label]) => (
          <button
            key={id} onClick={() => setSubTab(id)}
            style={{ ...secondaryBtn, background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)", borderColor: subTab === id ? "var(--navy)" : "var(--border)" }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "templates" && <PayRateTemplatesEditor payRateTemplates={payRateTemplates} persistPayRateTemplates={persistPayRateTemplates} />}
      {subTab === "rules" && <PayRateRulesEditor accounts={accounts} zones={zones} payRateTemplates={payRateTemplates} payRateRules={payRateRules} persistPayRateRules={persistPayRateRules} />}
    </div>
  );
}

const PAY_RATE_WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function makeBlankPayRateLine() {
  return { id: `line_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, days: [1, 2, 3, 4, 5], holiday: false, startTime: "00:00", endTime: "00:00", rate: "" };
}
function makeBlankPayRateTemplate() {
  return { id: `rate_${Date.now()}`, name: "", lines: [makeBlankPayRateLine()] };
}

// A quick, at-a-glance summary of what a template actually pays — shown
// next to its name wherever it's listed, since the name itself is just
// a label (e.g. "$28.00" typed as a name pays nothing unless a line
// underneath actually has that number in its $ field).
function describeTemplateRate(template) {
  const rates = (template?.lines || []).map((l) => Number(l.rate) || 0);
  if (rates.length === 0 || rates.every((r) => r === 0)) return "No $ rate set";
  const unique = Array.from(new Set(rates.filter((r) => r > 0)));
  if (unique.length === 1) return `$${unique[0].toFixed(2)}/hr`;
  return `$${Math.min(...unique).toFixed(2)}–$${Math.max(...unique).toFixed(2)}/hr (${rates.length} tiers)`;
}

function PayRateTemplatesEditor({ payRateTemplates, persistPayRateTemplates }) {
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(null);
  const showToast = useToast();
  const showConfirm = useConfirm();

  function startNew() { setEditingId(null); setForm(makeBlankPayRateTemplate()); }
  function startEdit(t) { setEditingId(t.id); setForm({ ...t, lines: t.lines.map((l) => ({ ...l })) }); }
  function cancel() { setEditingId(null); setForm(null); }

  async function save() {
    if (!form.name.trim()) { showToast("Name is required.", "error"); return; }
    if (form.lines.length === 0) { showToast("Add at least one rate line.", "error"); return; }
    if (form.lines.every((l) => !Number(l.rate))) {
      showToast("Every line is $0/hour — set the $ amount on at least one line (the Template name is just a label, it doesn't set the rate).", "error");
      return;
    }
    const record = { ...form, name: form.name.trim(), lines: form.lines.map((l) => ({ ...l, rate: Number(l.rate) || 0 })) };
    const ok = editingId
      ? await persistPayRateTemplates("update", { id: editingId, record })
      : await persistPayRateTemplates("add", { record });
    if (ok) { showToast(editingId ? "Template saved." : "Template created."); cancel(); }
    else showToast("Couldn't save — try again.", "error");
  }

  function remove(t) {
    showConfirm(`Delete rate template "${t.name}"? Any rate rule using it will stop resolving a rate.`, async () => {
      const ok = await persistPayRateTemplates("remove", { id: t.id });
      if (ok) showToast("Template deleted.");
    });
  }

  function updateLine(idx, patch) {
    setForm((f) => ({ ...f, lines: f.lines.map((l, i) => (i === idx ? { ...l, ...patch } : l)) }));
  }
  function addLine() { setForm((f) => ({ ...f, lines: [...f.lines, makeBlankPayRateLine()] })); }
  function removeLine(idx) { setForm((f) => ({ ...f, lines: f.lines.filter((_, i) => i !== idx) })); }
  function toggleDay(idx, d) {
    setForm((f) => ({ ...f, lines: f.lines.map((l, i) => (i === idx ? { ...l, days: l.days.includes(d) ? l.days.filter((x) => x !== d) : [...l.days, d].sort() } : l)) }));
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <SectionTitle icon={DollarSign} title="Rate Templates" small />
        {!form && <button style={primaryBtn} onClick={startNew}>+ New template</button>}
      </div>
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 16, maxWidth: 720 }}>
        A template is a set of $/hour rates by day of week, time of day, and public holidays — e.g. a weekday day rate, a weekday night differential, a weekend rate, and a public holiday rate. For a given moment, the most specific line wins: a holiday line (only on an actual public holiday) beats a day-of-week line, and a narrower time window beats an all-day one.
      </div>

      {form && (
        <div style={{ padding: 16, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", marginBottom: 20, maxWidth: 760 }}>
          <Field label="Template name (just a label — set the actual $ rate on each line below)">
            <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Standard, Weeknights, T77 Night Rate" style={selectStyle} />
          </Field>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }}>
            {form.lines.map((l, idx) => (
              <div key={l.id} style={{ padding: 10, borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel-alt)" }}>
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }} title="Leave this unchecked for a line that applies on normal working days — only check it for a special rate that applies on public holidays and nothing else.">
                    <input type="checkbox" checked={l.holiday} onChange={(e) => updateLine(idx, { holiday: e.target.checked })} /> Only on public holidays
                  </label>
                  {!l.holiday && (
                    <div style={{ display: "flex", gap: 4 }}>
                      {PAY_RATE_WEEKDAY_LABELS.map((lbl, d) => (
                        <button
                          key={d} onClick={() => toggleDay(idx, d)}
                          style={{ width: 32, height: 26, borderRadius: 5, border: `1px solid ${l.days.includes(d) ? "var(--navy)" : "var(--border)"}`, background: l.days.includes(d) ? "var(--navy)" : "var(--panel)", color: l.days.includes(d) ? "#fff" : "var(--text)", fontSize: 10.5, cursor: "pointer" }}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  )}
                  <button onClick={() => removeLine(idx)} style={{ ...iconBtn, marginLeft: "auto" }} title="Remove line"><Trash2 size={13} color="var(--breach)" /></button>
                </div>
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5 }}>
                    <input
                      type="checkbox" checked={l.startTime === l.endTime}
                      onChange={(e) => updateLine(idx, e.target.checked ? { startTime: "00:00", endTime: "00:00" } : { startTime: "00:00", endTime: "23:59" })}
                    /> All day
                  </label>
                  {l.startTime !== l.endTime && (
                    <>
                      <Time24Input value={l.startTime} onChange={(e) => updateLine(idx, { startTime: e.target.value })} style={{ ...selectStyle, width: 80 }} />
                      <span style={{ fontSize: 11.5 }}>to</span>
                      <Time24Input value={l.endTime} onChange={(e) => updateLine(idx, { endTime: e.target.value })} style={{ ...selectStyle, width: 80 }} />
                    </>
                  )}
                  <span style={{ fontSize: 11.5, marginLeft: "auto" }}>$</span>
                  <input type="number" min={0} step={0.5} value={l.rate} onChange={(e) => updateLine(idx, { rate: e.target.value })} placeholder="rate" style={{ ...selectStyle, width: 90 }} />
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>/hour</span>
                </div>
              </div>
            ))}
          </div>
          <button onClick={addLine} style={{ ...secondaryBtn, marginTop: 10 }}>+ Add rate line</button>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <button style={primaryBtn} onClick={save}>Save template</button>
            <button style={secondaryBtn} onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {payRateTemplates.map((t) => (
          <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>{t.name}</div>
              <div style={{ fontSize: 11.5, color: describeTemplateRate(t) === "No $ rate set" ? "var(--warn)" : "var(--text-dim)" }}>
                {t.lines.length} rate line{t.lines.length === 1 ? "" : "s"} · {describeTemplateRate(t)}
              </div>
            </div>
            <button onClick={() => startEdit(t)} style={iconBtn}><Pencil size={13} /></button>
            <button onClick={() => remove(t)} style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
          </div>
        ))}
        {payRateTemplates.length === 0 && !form && <Empty text="No rate templates yet." />}
      </div>
    </div>
  );
}

function makeBlankPayRateRule() {
  return { id: `payrule_${Date.now()}`, templateId: "", staffLoginName: "", run: "", effectiveFrom: isoDateOnly(new Date().toISOString()) };
}

function PayRateRulesEditor({ accounts, zones, payRateTemplates, payRateRules, persistPayRateRules }) {
  const [form, setForm] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const showToast = useToast();
  const showConfirm = useConfirm();
  const patrolmen = accounts.filter((a) => a.role === "patrolman" || a.role === "provider");
  const templateById = new Map(payRateTemplates.map((t) => [t.id, t]));

  function startNew() { setEditingId(null); setForm(makeBlankPayRateRule()); }
  function startEdit(r) { setEditingId(r.id); setForm({ ...r, staffLoginName: r.staffLoginName || "", run: r.run || "" }); }
  function cancel() { setEditingId(null); setForm(null); }

  async function save() {
    if (!form.templateId) { showToast("Choose a rate template.", "error"); return; }
    const record = { ...form, staffLoginName: form.staffLoginName || null, run: form.run || null };
    const ok = editingId
      ? await persistPayRateRules("update", { id: editingId, record })
      : await persistPayRateRules("add", { record });
    if (ok) { showToast(editingId ? "Rule saved." : "Rate rule added."); cancel(); }
    else showToast("Couldn't save — try again.", "error");
  }

  function remove(r) {
    showConfirm("Remove this pay rate rule?", async () => {
      const ok = await persistPayRateRules("remove", { id: r.id });
      if (ok) showToast("Rule removed.");
    });
  }

  function describeScope(r) {
    if (r.staffLoginName && r.run) return `${accounts.find((a) => a.loginName === r.staffLoginName)?.displayName || r.staffLoginName} at ${r.run}`;
    if (r.run) return `Everyone at ${r.run}`;
    if (r.staffLoginName) return accounts.find((a) => a.loginName === r.staffLoginName)?.displayName || r.staffLoginName;
    return "Company default";
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <SectionTitle icon={DollarSign} title="Rate Rules" small />
        {!form && <button style={primaryBtn} onClick={startNew} disabled={payRateTemplates.length === 0}>+ New rule</button>}
      </div>
      <div style={{ fontSize: 11.5, color: "var(--warn)", marginBottom: 10, maxWidth: 720 }}>
        A rule only applies to shifts dated on or after its "Effective from" date — it never changes pay for shifts already worked before that date, even after you approve them.
      </div>
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 16, maxWidth: 720 }}>
        Assign a rate template to everyone (company default), to everyone on one run, to one guard everywhere, or to one guard on one run. The most specific match wins: guard+run beats run, run beats guard, guard beats the company default.
      </div>
      {payRateTemplates.length === 0 && <div style={{ fontSize: 12.5, color: "var(--warn)", marginBottom: 14 }}>Add a Rate Template first.</div>}

      {form && (
        <div style={{ padding: 16, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", marginBottom: 20, maxWidth: 620 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 10 }}>{editingId ? "Edit rule" : "New rule"}</div>
          <Field label="Rate template">
            <select value={form.templateId} onChange={(e) => setForm((f) => ({ ...f, templateId: e.target.value }))} style={selectStyle}>
              <option value="">Choose a template…</option>
              {payRateTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </Field>
          <div style={{ display: "flex", gap: 10 }}>
            <Field label="Guard (optional)" style={{ flex: 1 }}>
              <select value={form.staffLoginName} onChange={(e) => setForm((f) => ({ ...f, staffLoginName: e.target.value }))} style={selectStyle}>
                <option value="">Everyone</option>
                {patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName}</option>)}
              </select>
            </Field>
            <Field label="Run (optional)" style={{ flex: 1 }}>
              <select value={form.run} onChange={(e) => setForm((f) => ({ ...f, run: e.target.value }))} style={selectStyle}>
                <option value="">Every run</option>
                {zones.map((z) => <option key={z} value={z}>{z}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Effective from"><input type="date" value={form.effectiveFrom} onChange={(e) => setForm((f) => ({ ...f, effectiveFrom: e.target.value }))} style={selectStyle} /></Field>
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button style={primaryBtn} onClick={save}>{editingId ? "Save changes" : "Save rule"}</button>
            <button style={secondaryBtn} onClick={cancel}>Cancel</button>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {payRateRules.map((r) => (
          <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>{describeScope(r)}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                {templateById.get(r.templateId)?.name || "(deleted template)"}
                {templateById.get(r.templateId) && <span style={{ color: describeTemplateRate(templateById.get(r.templateId)) === "No $ rate set" ? "var(--warn)" : "var(--text-dim)" }}> — {describeTemplateRate(templateById.get(r.templateId))}</span>}
                {" "}· from {r.effectiveFrom}
              </div>
            </div>
            <button onClick={() => startEdit(r)} style={iconBtn}><Pencil size={13} /></button>
            <button onClick={() => remove(r)} style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
          </div>
        ))}
        {payRateRules.length === 0 && <Empty text="No rate rules yet — everyone resolves to no rate until you add at least a company default." />}
      </div>
    </div>
  );
}

// Picks the best available times to prefill a shift's edit fields —
// clocked times if the patrolman actually clocked in/out, else the
// rostered times — as plain "HH:MM" strings (day rollover for an
// overnight shift is worked out separately via rosteredShiftStartEndIso).
// Shared between a single row's initial fields and bulk-approve, so
// one click or a whole batch both approve using the same priority the
// old "Use clocked"/"Use rostered" buttons used.
function isoTimeHHMM(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function defaultShiftApproval(shift, payRateRules) {
  const ts = shift.timesheet || {};
  let startTime = shift.startTime, endTime = shift.endTime;
  if (shift.attendance?.clockInAt && shift.attendance?.clockOutAt) {
    startTime = isoTimeHHMM(shift.attendance.clockInAt);
    endTime = isoTimeHHMM(shift.attendance.clockOutAt);
  }
  const resolvedRule = resolveRateRule(payRateRules, { dateIso: shift.date, staffLoginName: shift.patrolmanLoginName, run: shift.region });
  return { startTime, endTime, breakMinutes: ts.guardBreakMinutes || 0, payTemplateId: ts.payTemplateId || resolvedRule?.templateId || "" };
}

function ControlRoomTimesheets({ accounts, zones, payRateTemplates, payRateRules, publicHolidays }) {
  const [shifts, setShifts] = useState(null);
  const [error, setError] = useState("");
  // Defaults to a wide-enough window that a shift from a few days ago —
  // still sitting unapproved because nobody got to it yet — doesn't
  // silently fall outside what's shown the next time someone opens this
  // tab; "today only forward" previously hid exactly that.
  const [filterFrom, setFilterFrom] = useState(isoDateOnly(new Date(Date.now() - 14 * 86400000).toISOString()));
  const [filterTo, setFilterTo] = useState(isoDateOnly(new Date(Date.now() + 7 * 86400000).toISOString()));
  const [filterRun, setFilterRun] = useState("");
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const showToast = useToast();

  async function load() {
    try { setShifts(await fetchAllShifts()); setError(""); } catch (e) { setError(e.message || "Couldn't load shifts."); }
  }
  useEffect(() => { load(); }, []);

  function onChanged(updated) {
    setShifts((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setSelected((prev) => { if (!prev.has(updated.id)) return prev; const next = new Set(prev); next.delete(updated.id); return next; });
  }

  const templateById = new Map(payRateTemplates.map((t) => [t.id, t]));

  const filtered = (shifts || [])
    .filter((s) => (!filterFrom || s.date >= filterFrom) && (!filterTo || s.date <= filterTo) && (!filterRun || s.region === filterRun))
    .sort((a, b) => new Date(`${a.date}T${a.startTime}`) - new Date(`${b.date}T${b.startTime}`));

  const groups = [];
  const groupByRun = new Map();
  for (const s of filtered) {
    if (!groupByRun.has(s.region)) { groupByRun.set(s.region, { run: s.region, shifts: [] }); groups.push(groupByRun.get(s.region)); }
    groupByRun.get(s.region).shifts.push(s);
  }

  const selectableIds = filtered.filter((s) => s.timesheet?.status !== "approved").map((s) => s.id);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));

  function toggleSelect(id) {
    setSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }
  function toggleSelectAll() {
    setSelected(allSelected ? new Set() : new Set(selectableIds));
  }

  async function bulkApprove() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkBusy(true);
    let okCount = 0, failCount = 0;
    for (const id of ids) {
      const shift = filtered.find((s) => s.id === id);
      if (!shift) continue;
      const def = defaultShiftApproval(shift, payRateRules);
      const { start, end } = rosteredShiftStartEndIso(shift.date, def.startTime, def.endTime);
      try {
        const updated = await reviewTimesheet({ shiftId: id, action: "approve", start, end, breakMinutes: def.breakMinutes, payTemplateId: def.payTemplateId || null });
        setShifts((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        okCount++;
      } catch (e) { failCount++; }
    }
    setSelected(new Set());
    setBulkBusy(false);
    showToast(failCount === 0 ? `Approved ${okCount} shift${okCount === 1 ? "" : "s"}.` : `Approved ${okCount}, ${failCount} failed — check them individually.`, failCount === 0 ? undefined : "error");
  }
  async function bulkReject() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkBusy(true);
    let okCount = 0, failCount = 0;
    for (const id of ids) {
      try {
        const updated = await reviewTimesheet({ shiftId: id, action: "reject", reason: "" });
        setShifts((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        okCount++;
      } catch (e) { failCount++; }
    }
    setSelected(new Set());
    setBulkBusy(false);
    showToast(failCount === 0 ? `Rejected ${okCount} shift${okCount === 1 ? "" : "s"}.` : `Rejected ${okCount}, ${failCount} failed.`, failCount === 0 ? undefined : "error");
  }

  const thStyle = { textAlign: "left", padding: "8px 10px", fontSize: 10.5, fontWeight: 700, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.3, borderBottom: "1px solid var(--border)", whiteSpace: "nowrap" };

  return (
    <div>
      <SectionTitle icon={CalendarDays} title="Timesheets" small />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 14, maxWidth: 760 }}>
        Every roster entry with a Clock-in start and end time set (Roster, or Schedule) shows up here automatically — nothing to create separately. Start/End/Break are editable right in the row — adjust if needed, then tap ✓ to approve; no extra confirm step. Pay estimates use Pay Rates and freeze once a shift is approved.
      </div>

      <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <Field label="From" style={{ marginBottom: 0 }}><input type="date" value={filterFrom} onChange={(e) => setFilterFrom(e.target.value)} style={selectStyle} /></Field>
        <Field label="To" style={{ marginBottom: 0 }}><input type="date" value={filterTo} onChange={(e) => setFilterTo(e.target.value)} style={selectStyle} /></Field>
        <Field label="Run" style={{ marginBottom: 0 }}>
          <select value={filterRun} onChange={(e) => setFilterRun(e.target.value)} style={selectStyle}>
            <option value="">All runs</option>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </Field>
        {selected.size > 0 && (
          <div style={{ display: "flex", gap: 8, marginLeft: "auto", alignItems: "center" }}>
            <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>{selected.size} selected</div>
            <button style={{ ...primaryBtn, padding: "6px 12px", fontSize: 11.5 }} disabled={bulkBusy} onClick={bulkApprove}>{bulkBusy ? "Working…" : "Approve selected"}</button>
            <button style={{ ...secondaryBtn, padding: "6px 12px", fontSize: 11.5, color: "var(--breach)", borderColor: "var(--breach)" }} disabled={bulkBusy} onClick={bulkReject}>Reject selected</button>
          </div>
        )}
      </div>

      {error && <div style={{ color: "var(--breach)", fontSize: 12.5, marginBottom: 12 }}>{error}</div>}
      {shifts === null ? (
        <Empty text="Loading…" />
      ) : filtered.length === 0 ? (
        <Empty text="No rostered shifts with clock-in times set in this range." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          {groups.map((g) => {
            const approvedCount = g.shifts.filter((s) => s.timesheet?.status === "approved").length;
            const approvedHours = g.shifts.reduce((sum, s) => sum + (s.timesheet?.status === "approved" ? (s.timesheet.paySnapshot?.netHours || 0) : 0), 0);
            const approvedPay = g.shifts.reduce((sum, s) => sum + (s.timesheet?.status === "approved" ? (s.timesheet.paySnapshot?.netPay || 0) : 0), 0);
            return (
              <div key={g.run || "unassigned"}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "6px 2px", marginBottom: 6 }}>
                  <div style={{ fontSize: 13, fontWeight: 700 }}>{g.run || "Unassigned"}</div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>Approved {approvedCount} of {g.shifts.length} · {approvedHours.toFixed(2)} h · ${approvedPay.toFixed(2)} est.</div>
                </div>
                <div style={{ overflowX: "auto", border: "1px solid var(--border)", borderRadius: 10 }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, minWidth: 940 }}>
                    <thead>
                      <tr>
                        <th style={{ ...thStyle, width: 28 }}><input type="checkbox" checked={allSelected} onChange={toggleSelectAll} title="Select all not yet approved" /></th>
                        <th style={thStyle}>Date</th>
                        <th style={thStyle}>Staff</th>
                        <th style={{ ...thStyle, minWidth: 190 }}>Rostered / Clock</th>
                        <th style={thStyle}>Start</th>
                        <th style={thStyle}>End</th>
                        <th style={thStyle}>Break</th>
                        <th style={thStyle}>Hours</th>
                        <th style={{ ...thStyle, minWidth: 150 }}>Pay</th>
                        <th style={{ ...thStyle, minWidth: 120 }}>Notes</th>
                        <th style={thStyle}>Approve</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.shifts.map((s) => (
                        <ShiftReviewRow
                          key={s.id} shift={s} onChanged={onChanged}
                          payRateTemplates={payRateTemplates} payRateRules={payRateRules} publicHolidays={publicHolidays} templateById={templateById}
                          selected={selected.has(s.id)} onToggleSelect={() => toggleSelect(s.id)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ShiftReviewRow({ shift, onChanged, payRateTemplates, payRateRules, publicHolidays, templateById, selected, onToggleSelect }) {
  const ts = shift.timesheet || {};
  const approved = ts.status === "approved";
  const rejected = ts.status === "rejected";
  const failedAttempts = (shift.clockAttempts || []).filter((a) => a.result !== "ok");
  const resolvedRule = resolveRateRule(payRateRules, { dateIso: shift.date, staffLoginName: shift.patrolmanLoginName, run: shift.region });
  const resolvedTemplateId = resolvedRule?.templateId || "";
  const def = defaultShiftApproval(shift, payRateRules);

  const [startTime, setStartTime] = useState(approved ? isoTimeHHMM(ts.approvedStart) : def.startTime);
  const [endTime, setEndTime] = useState(approved ? isoTimeHHMM(ts.approvedEnd) : def.endTime);
  const [breakMinutes, setBreakMinutes] = useState(approved ? (ts.approvedBreakMinutes || 0) : def.breakMinutes);
  const [templateId, setTemplateId] = useState(ts.payTemplateId || def.payTemplateId || resolvedTemplateId);
  const [showReject, setShowReject] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [manualClockKind, setManualClockKind] = useState(null); // null | "in" | "out"
  const [manualTime, setManualTime] = useState("");
  const [manualNote, setManualNote] = useState("");
  const [busy, setBusy] = useState(false);
  const showToast = useToast();

  const { start: editStart, end: editEnd } = rosteredShiftStartEndIso(shift.date, startTime, endTime);
  const previewTemplate = templateById.get(templateId) || null;
  const preview = (!approved && startTime && endTime)
    ? computeShiftPay({ start: editStart, end: editEnd, breakMinutes: Number(breakMinutes) || 0 }, previewTemplate, publicHolidays)
    : null;
  const displayHours = approved ? ts.paySnapshot?.netHours : preview?.netHours;
  const displayPay = approved ? ts.paySnapshot?.netPay : preview?.netPay;

  function useSource(src) {
    if (src === "rostered") { setStartTime(shift.startTime); setEndTime(shift.endTime); }
    else if (src === "clocked" && shift.attendance?.clockInAt && shift.attendance?.clockOutAt) {
      setStartTime(isoTimeHHMM(shift.attendance.clockInAt)); setEndTime(isoTimeHHMM(shift.attendance.clockOutAt));
    } else if (src === "suggested" && ts.guardStart) {
      setStartTime(isoTimeHHMM(ts.guardStart)); setEndTime(isoTimeHHMM(ts.guardEnd)); setBreakMinutes(ts.guardBreakMinutes || 0);
    }
  }
  const matchesRostered = startTime === shift.startTime && endTime === shift.endTime;
  const matchesClocked = !!(shift.attendance?.clockInAt && shift.attendance?.clockOutAt && startTime === isoTimeHHMM(shift.attendance.clockInAt) && endTime === isoTimeHHMM(shift.attendance.clockOutAt));

  async function doApprove() {
    setBusy(true);
    try {
      const updated = await reviewTimesheet({ shiftId: shift.id, action: "approve", start: editStart, end: editEnd, breakMinutes: Number(breakMinutes) || 0, payTemplateId: templateId || null });
      onChanged(updated); showToast("Approved.");
    } catch (e) { showToast(e.message || "Couldn't approve.", "error"); }
    setBusy(false);
  }
  async function doReject() {
    setBusy(true);
    try {
      const updated = await reviewTimesheet({ shiftId: shift.id, action: "reject", reason: rejectReason });
      onChanged(updated); setShowReject(false); showToast("Rejected.");
    } catch (e) { showToast(e.message || "Couldn't reject.", "error"); }
    setBusy(false);
  }
  async function doUnapprove() {
    setBusy(true);
    try {
      const updated = await reviewTimesheet({ shiftId: shift.id, action: "unapprove" });
      onChanged(updated); showToast("Reopened for review.");
    } catch (e) { showToast(e.message || "Couldn't reopen.", "error"); }
    setBusy(false);
  }
  function openManualClock(kind) {
    setManualTime(toLocalInputValue(new Date().toISOString()));
    setManualNote("");
    setManualClockKind(kind);
  }
  async function doManualClock() {
    if (!manualNote.trim()) { showToast("A note explaining why is required.", "error"); return; }
    setBusy(true);
    try {
      const updated = await manualClockShift({ shiftId: shift.id, kind: manualClockKind, time: fromLocalInputValue(manualTime), note: manualNote.trim() });
      onChanged(updated); setManualClockKind(null); showToast(`Clocked ${manualClockKind} for ${shift.patrolmanName}.`);
    } catch (e) { showToast(e.message || "Couldn't clock — try again.", "error"); }
    setBusy(false);
  }

  const tdStyle = { padding: "8px 10px", borderBottom: "1px solid var(--border)", verticalAlign: "top" };
  const tinyBtn = { ...secondaryBtn, padding: "1px 6px", fontSize: 10, marginLeft: 6 };
  const rowDate = new Date(`${shift.date}T00:00:00`);

  return (
    <>
      <tr style={approved ? { background: "var(--panel-alt)" } : rejected ? { background: "#FEF2F2" } : undefined}>
        <td style={tdStyle}><input type="checkbox" checked={selected} disabled={approved} onChange={onToggleSelect} /></td>
        <td style={tdStyle}>{rowDate.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}</td>
        <td style={tdStyle}>
          <div style={{ fontWeight: 700 }}>{shift.patrolmanName}</div>
          <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{shift.confirmation}</div>
        </td>
        <td style={{ ...tdStyle, fontSize: 11 }}>
          <div>
            📋 {shift.startTime}–{shift.endTime}
            {matchesRostered ? <span style={{ color: "var(--ok)", fontSize: 10, marginLeft: 6 }}>✓ in use</span> : !approved && <button style={tinyBtn} onClick={() => useSource("rostered")}>▶ use</button>}
          </div>
          {shift.attendance?.clockInAt ? (
            <div style={{ marginTop: 3 }}>
              🕒 {fmtTime(shift.attendance.clockInAt)}–{shift.attendance.clockOutAt ? fmtTime(shift.attendance.clockOutAt) : "…"}
              {shift.attendance.clockInMethod === "manual" && <span title="Clocked in by Control Room" style={{ color: "var(--warn)" }}> (CR)</span>}
              {matchesClocked ? <span style={{ color: "var(--ok)", fontSize: 10, marginLeft: 6 }}>✓ in use</span> : (!approved && shift.attendance.clockOutAt && <button style={tinyBtn} onClick={() => useSource("clocked")}>▶ use</button>)}
            </div>
          ) : (
            <div style={{ marginTop: 3, color: "var(--text-dim)" }}>Not clocked in yet.</div>
          )}
          {ts.guardStart && (
            <div style={{ marginTop: 3 }}>
              Suggested: {fmtTime(ts.guardStart)}–{fmtTime(ts.guardEnd)}
              {!approved && <button style={tinyBtn} onClick={() => useSource("suggested")}>▶ use</button>}
            </div>
          )}
          {failedAttempts.length > 0 && <div style={{ marginTop: 3, color: "var(--warn)" }}>{failedAttempts.length} failed attempt{failedAttempts.length === 1 ? "" : "s"}</div>}
          <div style={{ marginTop: 3, color: approved ? "var(--ok)" : rejected ? "var(--breach)" : "var(--warn)" }}>
            {approved ? `Approved by ${ts.approvedBy}` : rejected ? `Rejected${ts.rejectReason ? `: ${ts.rejectReason}` : ""}` : "Not approved yet"}
          </div>
        </td>
        <td style={tdStyle}><Time24Input value={startTime} onChange={(e) => setStartTime(e.target.value)} disabled={approved} style={{ ...selectStyle, width: 64, fontSize: 12, padding: "4px 6px" }} /></td>
        <td style={tdStyle}><Time24Input value={endTime} onChange={(e) => setEndTime(e.target.value)} disabled={approved} style={{ ...selectStyle, width: 64, fontSize: 12, padding: "4px 6px" }} /></td>
        <td style={tdStyle}><input type="number" min={0} value={breakMinutes} disabled={approved} onChange={(e) => setBreakMinutes(Number(e.target.value))} style={{ ...selectStyle, width: 56, fontSize: 12, padding: "4px 6px" }} /></td>
        <td style={{ ...tdStyle, fontWeight: 700 }}>{displayHours != null ? displayHours.toFixed(2) : "—"}</td>
        <td style={tdStyle}>
          <select value={templateId} disabled={approved} onChange={(e) => setTemplateId(e.target.value)} style={{ ...selectStyle, fontSize: 11, width: 140, marginBottom: 3 }}>
            <option value="">No rate template</option>
            {payRateTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.id === resolvedTemplateId ? " ★" : ""}</option>)}
          </select>
          <div style={{ fontWeight: 700 }}>{displayPay != null ? `$${displayPay.toFixed(2)}` : "—"}</div>
        </td>
        <td style={{ ...tdStyle, fontSize: 11, maxWidth: 160 }}>
          {shift.attendance?.clockInNote && <div>In: "{shift.attendance.clockInNote}"</div>}
          {shift.attendance?.clockOutNote && <div>Out: "{shift.attendance.clockOutNote}"</div>}
          {ts.guardNote && <div>Guard: "{ts.guardNote}"</div>}
          {!shift.attendance?.clockInNote && !shift.attendance?.clockOutNote && !ts.guardNote && <span style={{ color: "var(--text-dim)" }}>—</span>}
        </td>
        <td style={tdStyle}>
          {approved ? (
            <button style={{ ...secondaryBtn, padding: "4px 8px", fontSize: 11 }} disabled={busy} onClick={doUnapprove}>Reopen</button>
          ) : (
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
              <button title="Approve with the times shown" style={{ ...primaryBtn, padding: "4px 9px", fontSize: 13, lineHeight: 1 }} disabled={busy || !startTime || !endTime} onClick={doApprove}>✓</button>
              <button title="Reject" style={{ ...secondaryBtn, padding: "4px 9px", fontSize: 13, lineHeight: 1, color: "var(--breach)", borderColor: "var(--breach)" }} disabled={busy} onClick={() => setShowReject((v) => !v)}>⊘</button>
              {!shift.attendance?.clockInAt && <button style={{ ...secondaryBtn, padding: "4px 8px", fontSize: 10.5 }} onClick={() => openManualClock("in")}>Clock in</button>}
              {shift.attendance?.clockInAt && !shift.attendance?.clockOutAt && <button style={{ ...secondaryBtn, padding: "4px 8px", fontSize: 10.5 }} onClick={() => openManualClock("out")}>Clock out</button>}
            </div>
          )}
        </td>
      </tr>
      {showReject && (
        <tr>
          <td colSpan={11} style={{ ...tdStyle, background: "#FEF2F2" }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="Reason (optional)" style={{ ...selectStyle, fontSize: 12, flex: 1, maxWidth: 320 }} />
              <button style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11.5 }} onClick={() => setShowReject(false)}>Cancel</button>
              <button style={{ ...primaryBtn, background: "var(--breach)", padding: "5px 10px", fontSize: 11.5 }} disabled={busy} onClick={doReject}>{busy ? "Saving…" : "Confirm reject"}</button>
            </div>
          </td>
        </tr>
      )}
      {manualClockKind && (
        <tr>
          <td colSpan={11} style={{ ...tdStyle, background: "var(--panel-alt)" }}>
            <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>
              Clocking {manualClockKind} on {shift.patrolmanName}'s behalf — use this when they can't do it themselves (dead phone, no signal, etc). No GPS check runs; a note is required.
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input type="datetime-local" value={manualTime} onChange={(e) => setManualTime(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
              <input value={manualNote} onChange={(e) => setManualNote(e.target.value)} placeholder="Reason (required)" style={{ ...selectStyle, fontSize: 12, flex: 1, minWidth: 180 }} />
              <button style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11.5 }} onClick={() => setManualClockKind(null)}>Cancel</button>
              <button style={{ ...primaryBtn, padding: "5px 10px", fontSize: 11.5 }} disabled={busy || !manualNote.trim()} onClick={doManualClock}>{busy ? "Saving…" : `Confirm clock ${manualClockKind}`}</button>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

const PAY_FORTNIGHT_EPOCH = new Date(2024, 0, 1).getTime(); // 2024-01-01, a Monday
const MS_PER_DAY = 86400000;
function fortnightBounds(offset) {
  const daysSinceEpoch = Math.floor((Date.now() - PAY_FORTNIGHT_EPOCH) / MS_PER_DAY);
  const periodIndex = Math.floor(daysSinceEpoch / 14) + offset;
  const start = new Date(PAY_FORTNIGHT_EPOCH + periodIndex * 14 * MS_PER_DAY);
  const end = new Date(start.getTime() + 13 * MS_PER_DAY);
  return { start, end };
}
function isoDateOnlyLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function fmtDateOnly(d) {
  return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}
function makePayAdjustmentId() {
  return `padj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Pay side only — hours come straight from real attendance (see
// api/timesheets.js), never a separate hand-entered/imported timesheet.
// Client billing/invoicing is explicitly out of scope for this round.
function ControlRoomPaySheets({ accounts, payAdjustments, persistPayAdjustments, payPeriodStatus, persistPayPeriodStatus }) {
  const [offset, setOffset] = useState(0);
  const [shifts, setShifts] = useState(null);
  const [error, setError] = useState("");
  const [expandedLoginName, setExpandedLoginName] = useState(null);
  const showToast = useToast();

  const { start, end } = fortnightBounds(offset);
  const periodStart = isoDateOnlyLocal(start);
  const periodEnd = isoDateOnlyLocal(end);

  useEffect(() => {
    let cancelled = false;
    fetchAllShifts()
      .then((data) => { if (!cancelled) setShifts(data); })
      .catch((e) => { if (!cancelled) { setShifts([]); setError(e.message || "Couldn't load pay sheet data."); } });
    return () => { cancelled = true; };
  }, []);

  const patrolmen = accounts.filter((a) => a.role === "patrolman");
  const periodAdjustments = payAdjustments.filter((a) => a.date >= periodStart && a.date <= periodEnd);
  const approvedShiftsInPeriod = (shifts || []).filter((s) => s.timesheet?.status === "approved" && s.date >= periodStart && s.date <= periodEnd);

  const rows = patrolmen.map((p) => {
    // Pay is never recomputed here — it's whatever amount was frozen
    // into paySnapshot at approval time (see api/patrol-shifts.js),
    // using Pay Rates at the moment Dan approved it, so a later Rate
    // Rule/Template edit can't retroactively change pay someone's
    // already been paid for. A shift with no approved timesheet simply
    // contributes nothing — there's no separate "response rate" fallback,
    // and alarm-response jobs don't appear here at all.
    const patrolmanShifts = approvedShiftsInPeriod.filter((s) => s.patrolmanLoginName === p.loginName);
    const shiftHours = patrolmanShifts.reduce((sum, s) => sum + (s.timesheet.paySnapshot?.netHours || 0), 0);
    const shiftPay = patrolmanShifts.reduce((sum, s) => sum + (s.timesheet.paySnapshot?.netPay || 0), 0);
    const unratedShifts = patrolmanShifts.filter((s) => !s.timesheet.paySnapshot).length;

    const hours = Math.round(shiftHours * 100) / 100;
    const payAmount = Math.round(shiftPay * 100) / 100;
    const adjustmentsForP = periodAdjustments.filter((a) => a.patrolmanLoginName === p.loginName);
    const netAdjustments = adjustmentsForP.reduce((sum, a) => sum + (a.type === "addition" ? a.amount : -a.amount), 0);
    const finalPay = Math.round((payAmount + netAdjustments) * 100) / 100;
    const statusRow = payPeriodStatus.find((s) => s.patrolmanLoginName === p.loginName && s.periodStart === periodStart);
    const hasBankDetails = !!(p.bankName && p.bsb && p.bankAccountNumber);
    return { account: p, hours, shiftHours, shiftPay, unratedShifts, shifts: patrolmanShifts, payAmount, adjustments: adjustmentsForP, netAdjustments, finalPay, paid: !!statusRow?.paid, hasBankDetails };
  });

  async function togglePaid(row) {
    const ok = await persistPayPeriodStatus("set", { patrolmanLoginName: row.account.loginName, periodStart, periodEnd, paid: !row.paid });
    if (!ok) showToast("Couldn't update — try again.", "error");
  }

  function exportCsv() {
    const header = ["Patrolman", "Bank Name", "Account Name", "BSB", "Account Number", "Shift Hours", "Pay Amount", "Adjustments", "Final Pay", "Paid"];
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [header.map(esc).join(",")];
    rows.forEach((r) => {
      lines.push([
        r.account.displayName || r.account.loginName, r.account.bankName || "", r.account.bankAccountName || "", r.account.bsb || "", r.account.bankAccountNumber || "",
        r.hours.toFixed(2), r.payAmount.toFixed(2),
        r.netAdjustments.toFixed(2), r.finalPay.toFixed(2), r.paid ? "Yes" : "No",
      ].map(esc).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `pay-sheet-${periodStart}-to-${periodEnd}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
        <SectionTitle icon={CreditCard} title="Pay Sheets" small />
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button onClick={() => setOffset((o) => o - 1)} style={secondaryBtn}>← Prev</button>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>{fmtDateOnly(start)} – {fmtDateOnly(end)}</div>
          <button onClick={() => setOffset((o) => o + 1)} style={secondaryBtn}>Next →</button>
          {offset !== 0 && <button onClick={() => setOffset(0)} style={secondaryBtn}>Current period</button>}
          <button onClick={exportCsv} style={primaryBtn}><Download size={14} /> Export CSV</button>
        </div>
      </div>

      <div style={{ padding: "10px 14px", borderRadius: 8, background: "var(--panel-alt)", border: "1px solid var(--border)", fontSize: 12, color: "var(--text-dim)", marginBottom: 16 }}>
        Pay comes entirely from approved rostered shifts in Timesheets, using Pay Rates (frozen at the amount approved — a later rate change never retroactively alters it). Alarm-response jobs aren't shown here at all — a patrolman is paid for their shift, not per response.
      </div>

      {error && <div style={{ color: "var(--breach)", fontSize: 12.5, marginBottom: 12 }}>{error}</div>}
      {shifts === null && !error ? (
        <Empty text="Loading…" />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 24 }}>
          {rows.map((r) => {
            const expanded = expandedLoginName === r.account.loginName;
            return (
              <div key={r.account.loginName} style={{ padding: "12px 14px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{r.account.displayName || r.account.loginName}</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      {r.shifts.length} shift{r.shifts.length === 1 ? "" : "s"} · {r.hours.toFixed(2)} paid hrs
                      {!r.hasBankDetails && <span style={{ color: "var(--warn)" }}> · No bank details</span>}
                      {r.unratedShifts > 0 && <span style={{ color: "var(--warn)" }}> · {r.unratedShifts} shift{r.unratedShifts === 1 ? "" : "s"} with no Pay Rate resolved</span>}
                    </div>
                    {r.shiftHours > 0 && (
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 2 }}>
                        {r.shiftHours.toFixed(2)}h shift @ Pay Rates = ${r.shiftPay.toFixed(2)}
                      </div>
                    )}
                  </div>
                  <div style={{ fontSize: 12.5, width: 85, textAlign: "right" }}>${r.payAmount.toFixed(2)}</div>
                  <div style={{ fontSize: 11.5, color: r.netAdjustments === 0 ? "var(--text-dim)" : (r.netAdjustments > 0 ? "var(--ok)" : "var(--breach)"), width: 75, textAlign: "right" }}>
                    {r.netAdjustments !== 0 ? `${r.netAdjustments > 0 ? "+" : ""}$${r.netAdjustments.toFixed(2)}` : ""}
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 700, width: 95, textAlign: "right" }}>${r.finalPay.toFixed(2)}</div>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer", flexShrink: 0 }}>
                    <input type="checkbox" checked={r.paid} onChange={() => togglePaid(r)} /> Paid
                  </label>
                  <button onClick={() => setExpandedLoginName(expanded ? null : r.account.loginName)} style={{ background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer", flexShrink: 0 }}>
                    <ChevronDown size={15} style={{ transform: expanded ? "rotate(180deg)" : "none" }} />
                  </button>
                </div>
                {expanded && (
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
                    {r.shifts.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No approved shifts in this period.</div>
                    ) : null}
                    {r.shifts.length > 0 && (
                      <table style={{ width: "100%", fontSize: 11.5, borderCollapse: "collapse", marginTop: 8 }}>
                        <thead>
                          <tr style={{ color: "var(--text-dim)", textAlign: "left" }}>
                            <th style={{ padding: "3px 6px" }}>Shift</th><th>Run</th><th>Approved start</th><th>Approved end</th><th>Rate</th><th style={{ textAlign: "right" }}>Hours</th><th style={{ textAlign: "right" }}>Pay</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.shifts.map((s) => {
                            const snap = s.timesheet.paySnapshot;
                            return (
                              <tr key={s.id}>
                                <td style={{ padding: "3px 6px" }}>{s.date}</td>
                                <td>{s.siteName}</td>
                                <td>{fmtDateTime(s.timesheet.approvedStart)}</td>
                                <td>{fmtDateTime(s.timesheet.approvedEnd)}</td>
                                <td>{snap?.templateName || <span style={{ color: "var(--warn)" }}>none</span>}</td>
                                <td style={{ textAlign: "right" }}>{(snap?.netHours || 0).toFixed(2)}</td>
                                <td style={{ textAlign: "right" }}>${(snap?.netPay || 0).toFixed(2)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                    {r.adjustments.length > 0 && (
                      <div style={{ marginTop: 8, fontSize: 11.5, display: "flex", flexDirection: "column", gap: 2 }}>
                        {r.adjustments.map((a) => (
                          <div key={a.id} style={{ color: a.type === "addition" ? "var(--ok)" : "var(--breach)" }}>
                            {a.type === "addition" ? "+" : "-"}${a.amount.toFixed(2)} — {a.note || "(no note)"}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {rows.length === 0 && <Empty text="No patrolman logins yet." />}
        </div>
      )}

      <PayAdjustmentsEditor patrolmen={patrolmen} periodAdjustments={periodAdjustments} persistPayAdjustments={persistPayAdjustments} periodStart={periodStart} />
    </div>
  );
}

function PayAdjustmentsEditor({ patrolmen, periodAdjustments, persistPayAdjustments, periodStart }) {
  const [showForm, setShowForm] = useState(false);
  const [loginName, setLoginName] = useState(patrolmen[0]?.loginName || "");
  const [type, setType] = useState("addition");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  async function add() {
    const amt = Number(amount);
    if (!loginName || !amt || amt <= 0) return;
    const adjustment = { id: makePayAdjustmentId(), patrolmanLoginName: loginName, date: periodStart, type, amount: amt, note: note.trim() };
    const ok = await persistPayAdjustments("add", { adjustment });
    if (ok) { setAmount(""); setNote(""); setShowForm(false); showToast("Adjustment added."); } else showToast("Couldn't add — try again.", "error");
  }
  function remove(a) {
    showConfirm(`Remove this ${a.type} of $${a.amount.toFixed(2)}?`, async () => {
      const ok = await persistPayAdjustments("remove", { id: a.id });
      if (!ok) showToast("Couldn't remove — try again.", "error");
    });
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <SectionTitle icon={CreditCard} title="Pay adjustments this period" small />
        {!showForm && <button style={secondaryBtn} onClick={() => setShowForm(true)}>+ Add adjustment</button>}
      </div>
      {showForm && (
        <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)", marginBottom: 12, maxWidth: 560 }}>
          <div style={{ display: "flex", gap: 10, marginBottom: 8 }}>
            <select value={loginName} onChange={(e) => setLoginName(e.target.value)} style={{ ...selectStyle, flex: 1 }}>
              {patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName || p.loginName}</option>)}
            </select>
            <select value={type} onChange={(e) => setType(e.target.value)} style={{ ...selectStyle, width: 120 }}>
              <option value="addition">Addition</option>
              <option value="deduction">Deduction</option>
            </select>
            <input type="number" min={0} step={0.01} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount" style={{ ...selectStyle, width: 110 }} />
          </div>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" style={{ ...selectStyle, width: "100%", marginBottom: 8 }} />
          <div style={{ display: "flex", gap: 8 }}>
            <button style={secondaryBtn} onClick={() => setShowForm(false)}>Cancel</button>
            <button style={primaryBtn} onClick={add}>Add</button>
          </div>
        </div>
      )}
      {periodAdjustments.length === 0 ? (
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No adjustments this period.</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {periodAdjustments.map((a) => {
            const p = patrolmen.find((pp) => pp.loginName === a.patrolmanLoginName);
            return (
              <div key={a.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel)", fontSize: 12 }}>
                <div style={{ flex: 1 }}>{p?.displayName || a.patrolmanLoginName} — {a.note || "(no note)"}</div>
                <div style={{ color: a.type === "addition" ? "var(--ok)" : "var(--breach)", fontWeight: 600 }}>{a.type === "addition" ? "+" : "-"}${a.amount.toFixed(2)}</div>
                <button onClick={() => remove(a)} style={{ background: "none", border: "none", color: "var(--breach)", cursor: "pointer" }}><X size={13} /></button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Real, live numbers (dispatched / awaiting acknowledgement / scheduled)
// computed straight from `jobs` — the same data the classic Dispatch Board
// uses. Everything else on this dashboard (patrol run sheet progress,
// incident notifications, staff license alerts) needs tracking that
// doesn't exist yet, so it's left as an explicit placeholder rather than
// faked, per the "phase it" decision.
function ControlRoomDashboard({ jobs, onNavigate }) {
  const dispatched = jobs.filter((j) => j.status === "dispatched").length;
  const awaitingAck = jobs.filter((j) => j.status === "dispatched" && !j.acknowledgedAt).length;
  const scheduled = jobs.filter((j) => j.status === "scheduled").length;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div style={{ padding: "10px 14px", borderRadius: 8, background: "#FFFBEB", border: "1px solid var(--warn)", color: "#92400E", fontSize: 12 }}>
        Preview — the three numbers below are live from your real jobs. Patrol run sheet progress, incident notifications and staff license alerts will appear here once those are built.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0,1fr))", gap: 14 }}>
        <button onClick={() => onNavigate("dispatch")} style={{ textAlign: "left", borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "14px 16px", cursor: "pointer" }}>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 600 }}>Dispatched</div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }}>{dispatched}</div>
        </button>
        <button onClick={() => onNavigate("dispatch")} style={{ textAlign: "left", borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "14px 16px", cursor: "pointer" }}>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 600 }}>Awaiting acknowledgement</div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4, color: awaitingAck ? "var(--warn)" : undefined }}>{awaitingAck}</div>
        </button>
        <button onClick={() => onNavigate("dispatch")} style={{ textAlign: "left", borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel)", padding: "14px 16px", cursor: "pointer" }}>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 600 }}>Scheduled</div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }}>{scheduled}</div>
        </button>
      </div>
      <div style={{ borderRadius: 10, border: "1px dashed var(--border)", padding: 20, color: "var(--text-dim)", fontSize: 12.5, textAlign: "center" }}>
        Patrol run sheet progress · Incident report notifications · Staff license alerts — coming soon.
      </div>
    </div>
  );
}

// "By site" is still the mockup preview — there's no site-based shift
// model to back it yet. "By employee" is real: same roster data as
// Classic Tools -> Roster (per-guard, per-date entries), just laid out as
// a weekly grid instead of one day at a time. Nothing about the real
// roster or RosterView changes; this only reads `roster`, never writes it.
const SCHEDULE_DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
function ControlRoomSchedulePreview({ permanentPatrolSites, roster, persistRoster, accounts, zones = [], publishedWeeks, persistPublishedWeeks }) {
  const [creating, setCreating] = useState(null); // { date, run } to prefill, or null
  const [editing, setEditing] = useState(null); // a roster entry being edited
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState([]); // roster entry ids ticked in Select shifts
  const [copyOpen, setCopyOpen] = useState(false);
  const showConfirm = useConfirm();
  const [view, setView] = useState("employee");
  const [weekOffset, setWeekOffset] = useState(0);
  const showToast = useToast();

  const monday = addDays(mondayOfWeek(new Date()), weekOffset * 7);
  const weekDates = Array.from({ length: 7 }, (_, i) => dateOnlyISO(addDays(monday, i)));
  const fmtShort = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "short" });
  const weekLabel = `${fmtShort(weekDates[0])} – ${fmtShort(weekDates[6])} ${new Date(`${weekDates[6]}T00:00:00`).getFullYear()}`;
  const isPublished = publishedWeeks.some((w) => w.weekStart === weekDates[0]);

  async function togglePublish() {
    if (isPublished) {
      const ok = await persistPublishedWeeks("remove", { weekStart: weekDates[0] });
      if (ok) showToast("Marked as not published.");
    } else {
      const ok = await persistPublishedWeeks("add", { weekStart: weekDates[0], publishedAt: new Date().toISOString() });
      if (ok) showToast("Marked as published.");
    }
  }

  const patrolmen = accounts.filter((a) => a.role === "patrolman");

  // By region: every region, plus any other run name used on this week's roster.
  const regionRows = Array.from(new Set([...zones, ...roster.filter((r) => weekDates.includes(r.date) && r.run).map((r) => r.run)]));
  const sitesInRegion = (zone) => (permanentPatrolSites || []).filter((s) => s.region === zone).length;

  const segBtn = { padding: "7px 14px", fontSize: 12.5, fontWeight: 600, border: "none", background: "var(--panel)", color: "var(--text)", cursor: "pointer" };
  const thStyle = { textAlign: "left", padding: "9px 12px", fontSize: 11.5, fontWeight: 700, color: "var(--text-dim)", borderBottom: "1px solid var(--border)", whiteSpace: "nowrap" };
  const tdStyle = { padding: "12px", borderBottom: "1px solid var(--panel-alt)", verticalAlign: "middle" };

  // A roster entry in a grid cell: click to edit it, or (Select shifts) tick it.
  function EntryChip({ e, top, sub }) {
    const on = picked.includes(e.id);
    const box = { display: "block", width: "100%", textAlign: "center", fontSize: 11.5, padding: "3px 4px", borderRadius: 6, border: `1px solid ${on ? "var(--navy)" : "transparent"}`, background: on ? "var(--accent-dim)" : "none", cursor: "pointer", marginBottom: 2 };
    if (selecting) {
      return (
        <label style={box}>
          <input type="checkbox" checked={on} onChange={(ev) => setPicked((x) => (ev.target.checked ? [...x, e.id] : x.filter((id) => id !== e.id)))} style={{ marginRight: 4 }} />
          <span style={{ fontWeight: 600 }}>{top}</span>
          {sub && <div style={{ color: "var(--text-dim)" }}>{sub}</div>}
        </label>
      );
    }
    const clockable = !!(e.startTime && e.endTime);
    return (
      <button
        type="button" onClick={() => { setCreating(null); setEditing(e); }}
        title={clockable ? `Clockable ${e.startTime}–${e.endTime} — shows in Timesheets` : "No clock-in times set — won't show in Timesheets. Click to add them."}
        style={box}
      >
        <div style={{ fontWeight: 600 }}>{top} {clockable ? <span style={{ color: "var(--ok)" }}>●</span> : <span style={{ color: "var(--warn)" }} title="No clock-in times set">●</span>}</div>
        {sub && <div style={{ color: "var(--text-dim)" }}>{sub}</div>}
      </button>
    );
  }
  const weekEntries = roster.filter((r) => weekDates.includes(r.date));

  function entriesFor(patrolman, date) {
    return roster.filter((r) => r.date === date && (
      (patrolman.loginName && r.patrolmanLoginName === patrolman.loginName) ||
      (!r.patrolmanLoginName && r.patrolmanName === patrolman.displayName)
    ));
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ padding: "10px 14px", borderRadius: 8, background: "#FFFBEB", border: "1px solid var(--warn)", color: "#92400E", fontSize: 12 }}>
        {view === "employee"
          ? "\"By employee\" shows your real roster for this week, one row per patrolman. Publish is just a marker for now — it doesn't change what patrolmen see."
          : "\"By region\" shows the same real roster, one row per region: who is rostered to work each region each day. A region's run sheets go to whoever is rostered there. Use + Create shift (or click an empty day) to roster someone; edit or remove entries in Classic Tools → Roster."}
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>Schedule</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 3 }}>
            <span style={{ fontSize: 12.5, color: "var(--text-dim)" }}>All customers</span>
            <span style={{
              fontSize: 10.5, fontWeight: 700, padding: "2px 8px", borderRadius: 999,
              background: isPublished ? "#DCFCE7" : "var(--panel-alt)",
              color: isPublished ? "#166534" : "var(--text-dim)",
            }}>
              {isPublished ? "Published" : "Not published"}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button style={selecting ? { ...secondaryBtn, borderColor: "var(--navy)" } : secondaryBtn} onClick={() => { setSelecting((v) => !v); setPicked([]); setEditing(null); setCreating(null); }}>{selecting ? "Done selecting" : "Select shifts"}</button>
          <button style={secondaryBtn} onClick={() => setCopyOpen((v) => !v)}>Copy week</button>
          <button
            onClick={togglePublish}
            style={isPublished ? { ...secondaryBtn, color: "var(--ok)", borderColor: "var(--ok)" } : primaryBtn}
          >
            {isPublished ? "✓ Published — unpublish" : "Publish this week"}
          </button>
          <button style={primaryBtn} onClick={() => { setEditing(null); setSelecting(false); setPicked([]); setCreating({ date: weekDates.includes(todayISO()) ? todayISO() : weekDates[0], run: zones[0] || "" }); }}>+ Create shift</button>
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", border: "1px solid var(--border)", borderRadius: 8 }}>
          <button onClick={() => setWeekOffset((w) => w - 1)} style={{ ...segBtn, padding: "7px 11px" }}>‹</button>
          <span style={{ padding: "0 10px", fontSize: 12.5, fontWeight: 600, borderLeft: "1px solid var(--border)", borderRight: "1px solid var(--border)" }}>{weekLabel}</span>
          <button onClick={() => setWeekOffset((w) => w + 1)} style={{ ...segBtn, padding: "7px 11px" }}>›</button>
        </div>
        <button onClick={() => setWeekOffset(0)} style={secondaryBtn}>This week</button>
        <div style={{ display: "inline-flex", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
          <button onClick={() => setView("region")} style={{ ...segBtn, ...(view === "region" ? { background: "var(--navy)", color: "#fff" } : {}) }}>By region</button>
          <button onClick={() => setView("employee")} style={{ ...segBtn, ...(view === "employee" ? { background: "var(--navy)", color: "#fff" } : {}) }}>By employee</button>
        </div>
      </div>

      {selecting && (
        <RosterBulkBar
          picked={picked} setPicked={setPicked} weekEntries={weekEntries} zones={zones} patrolmen={patrolmen}
          persistRoster={persistRoster} showConfirm={showConfirm} onDone={() => { setSelecting(false); setPicked([]); }}
        />
      )}
      {copyOpen && <CopyRosterWeek weekDates={weekDates} weekEntries={weekEntries} roster={roster} persistRoster={persistRoster} onClose={() => setCopyOpen(false)} />}
      {editing && (
        <CreateRosterShift
          key={`edit-${editing.id}`}
          editing={editing}
          initial={{ date: editing.date, run: editing.run }}
          weekDates={weekDates}
          zones={zones}
          patrolmen={patrolmen}
          roster={roster}
          persistRoster={persistRoster}
          onClose={() => setEditing(null)}
        />
      )}
      {creating && !editing && (
        <CreateRosterShift
          key={`${creating.date}|${creating.run}`}
          initial={creating}
          weekDates={weekDates}
          zones={zones}
          patrolmen={patrolmen}
          roster={roster}
          persistRoster={persistRoster}
          onClose={() => setCreating(null)}
        />
      )}
      {view === "region" ? (
        <div style={{ overflowX: "auto", border: "1px solid var(--border)", borderRadius: 10 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5, minWidth: 640 }}>
            <thead>
              <tr>
                <th style={thStyle}>Region</th>
                {weekDates.map((date, i) => <th key={date} style={thStyle}>{SCHEDULE_DAY_LABELS[i]} {fmtShort(date)}</th>)}
              </tr>
            </thead>
            <tbody>
              {regionRows.length === 0 && (
                <tr><td colSpan={8} style={{ ...tdStyle, textAlign: "center", color: "var(--text-dim)" }}>No regions yet — add runs/zones first.</td></tr>
              )}
              {regionRows.map((zone) => (
                <tr key={zone}>
                  <td style={tdStyle}>
                    <div style={{ fontWeight: 700 }}>{zone}</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{sitesInRegion(zone)} site{sitesInRegion(zone) === 1 ? "" : "s"}</div>
                  </td>
                  {weekDates.map((date) => {
                    const entries = roster.filter((r) => r.date === date && (r.run || "") === zone);
                    return (
                      <td key={date} style={{ ...tdStyle, textAlign: "center" }}>
                        {entries.length === 0
                          ? <button type="button" onClick={() => { setEditing(null); setCreating({ date, run: zone }); }} title={`Roster someone to ${zone} on this day`} style={{ background: "none", border: "none", color: "var(--warn)", fontSize: 11, cursor: "pointer", padding: 0 }}>No one rostered · +</button>
                          : entries.map((e) => <EntryChip key={e.id} e={e} top={e.patrolmanName || "Patrolman"} sub={e.shift} />)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div style={{ overflowX: "auto", border: "1px solid var(--border)", borderRadius: 10 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5, minWidth: 640 }}>
            <thead>
              <tr>
                <th style={thStyle}>Patrolman</th>
                {weekDates.map((date, i) => <th key={date} style={thStyle}>{SCHEDULE_DAY_LABELS[i]} {fmtShort(date)}</th>)}
              </tr>
            </thead>
            <tbody>
              {patrolmen.length === 0 && (
                <tr><td colSpan={8} style={{ ...tdStyle, textAlign: "center", color: "var(--text-dim)" }}>No patrolman logins yet — add some under Staff.</td></tr>
              )}
              {patrolmen.map((p) => (
                <tr key={p.loginName}>
                  <td style={tdStyle}><div style={{ fontWeight: 700 }}>{p.displayName}</div></td>
                  {weekDates.map((date) => {
                    const entries = entriesFor(p, date);
                    return (
                      <td key={date} style={{ ...tdStyle, textAlign: "center" }}>
                        {entries.length === 0
                          ? <span style={{ color: "var(--text-dim)" }}>—</span>
                          : entries.map((e) => <EntryChip key={e.id} e={e} top={e.shift || "Rostered"} sub={e.run} />)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// "+ Create shift" on the Control Room Schedule: adds real roster entries
// (the same records Classic Tools -> Roster edits) — a patrolman on a
// region for a day, optionally repeated on other days of the shown week.
function CreateRosterShift({ initial, editing = null, weekDates, zones, patrolmen, roster, persistRoster, onClose }) {
  const showToast = useToast();
  const showConfirm = useConfirm();
  const knownLogin = editing && patrolmen.some((p) => p.loginName === editing.patrolmanLoginName) ? editing.patrolmanLoginName : "";
  const [date, setDate] = useState(initial.date);
  const [run, setRun] = useState(initial.run || zones[0] || "");
  const [loginName, setLoginName] = useState(editing ? knownLogin || "__custom__" : "");
  const [customName, setCustomName] = useState(editing && !knownLogin ? editing.patrolmanName || "" : "");
  const [shift, setShift] = useState(editing?.shift || "");
  // Entries made before Clock-in start/end existed (or imported from
  // Excel) only ever got the free-text Shift label — backfill the real
  // time fields from it here so opening one to fix it doesn't also
  // require retyping the Shift text just to trigger the auto-parse.
  const editingBackfill = editing && !editing.startTime && !editing.endTime ? parseShiftTimeRange(editing.shift) : null;
  const [startTime, setStartTime] = useState(editing?.startTime || editingBackfill?.startTime || "");
  const [endTime, setEndTime] = useState(editing?.endTime || editingBackfill?.endTime || "");
  const [alsoDays, setAlsoDays] = useState([]);
  const [error, setError] = useState("");
  const account = patrolmen.find((p) => p.loginName === loginName);
  const name = loginName === "__custom__" ? customName.trim() : account?.displayName || "";

  function pick(v) {
    setLoginName(v);
    const a = patrolmen.find((p) => p.loginName === v);
    if (a?.shift && !shift) setShift(a.shift);
  }

  function onShiftTextChange(text) {
    setShift(text);
    if (!startTime && !endTime) {
      const parsed = parseShiftTimeRange(text);
      if (parsed) { setStartTime(parsed.startTime); setEndTime(parsed.endTime); }
    }
  }

  const [saving, setSaving] = useState(false);
  async function save() {
    setError("");
    if (!date || !run || !name) { setError("Choose the date, region and patrolman."); return; }
    if (editing) {
      setSaving(true);
      const r = await persistRoster("update", {
        id: editing.id,
        entry: {
          ...editing,
          date,
          run,
          patrolmanLoginName: account ? account.loginName : loginName === "__custom__" ? "" : editing.patrolmanLoginName || "",
          patrolmanName: name,
          shift: shift.trim(),
          startTime: startTime || "",
          endTime: endTime || "",
          contactNumber: account?.contactNumber || (account ? "" : editing.contactNumber || ""),
          securityLicenceNumber: account?.securityLicenceNumber || (account ? "" : editing.securityLicenceNumber || ""),
        },
      });
      setSaving(false);
      if (!r?.ok) { setError("Couldn't save — try again."); return; }
      showToast("Roster entry updated.");
      onClose();
      return;
    }
    const dates = Array.from(new Set([date, ...alsoDays])).sort();
    const already = dates.filter((d) => roster.some((r) => r.date === d && r.run === run && ((account && r.patrolmanLoginName === account.loginName) || r.patrolmanName === name)));
    const todo = dates.filter((d) => !already.includes(d));
    if (!todo.length) { setError(`${name} is already rostered to ${run} on ${dates.length === 1 ? "that day" : "those days"}.`); return; }
    setSaving(true);
    let failed = 0;
    // One at a time: each save reads the latest roster on the server, so they can't overwrite each other.
    for (const [i, d] of todo.entries()) {
      const r = await persistRoster("add", {
        entry: {
          id: `roster_${Date.now()}_${i}`,
          date: d,
          run,
          patrolmanLoginName: account ? account.loginName : "",
          patrolmanName: name,
          shift: shift.trim(),
          startTime: startTime || "",
          endTime: endTime || "",
          contactNumber: account?.contactNumber || "",
          securityLicenceNumber: account?.securityLicenceNumber || "",
        },
      });
      if (!r?.ok) failed++;
    }
    setSaving(false);
    if (failed) { setError(`${failed} day${failed === 1 ? "" : "s"} couldn't be saved — try again.`); return; }
    showToast(`${name} rostered to ${run} on ${todo.length} day${todo.length === 1 ? "" : "s"}.${already.length ? ` (${already.length} already there, skipped.)` : ""}`);
    onClose();
  }

  const label = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" });
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 16, background: "var(--panel)", maxWidth: 640 }}>
      <SectionTitle icon={UserPlus} title={editing ? "Edit roster entry" : "Add to roster"} small />
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <Field label="Date" style={{ width: 170 }}>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={selectStyle} />
        </Field>
        <Field label="Region" style={{ flex: 1, minWidth: 160 }}>
          <select value={run} onChange={(e) => setRun(e.target.value)} style={selectStyle}>
            <option value="">Choose a region…</option>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </Field>
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <Field label="Patrolman" style={{ flex: 1, minWidth: 200 }}>
          <select value={loginName} onChange={(e) => pick(e.target.value)} style={selectStyle}>
            <option value="">Choose a patrolman…</option>
            {patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName}</option>)}
            <option value="__custom__">Someone else (type a name)</option>
          </select>
        </Field>
        <Field label="Shift" style={{ flex: 1, minWidth: 160 }}>
          <input value={shift} onChange={(e) => onShiftTextChange(e.target.value)} placeholder="e.g. Night 22:00–06:00" style={selectStyle} />
        </Field>
      </div>
      {loginName === "__custom__" && (
        <Field label="Name"><input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="Patrolman's name" style={selectStyle} /></Field>
      )}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <Field label="Clock-in start" style={{ width: 120 }}><Time24Input value={startTime} onChange={(e) => setStartTime(e.target.value)} style={selectStyle} /></Field>
        <Field label="Clock-in end" style={{ width: 120 }}><Time24Input value={endTime} onChange={(e) => setEndTime(e.target.value)} style={selectStyle} /></Field>
        <div style={{ flex: 1, minWidth: 200, fontSize: 11, color: "var(--text-dim)", paddingBottom: 10 }}>
          Set both so this shows up in Timesheets for confirm/clock-in/clock-out. Leave blank for a roster entry with no clock-in tracking.
        </div>
      </div>
      {!editing && <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", margin: "4px 0 6px" }}>Also on (this week)</div>}
      <div style={{ display: editing ? "none" : "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
        {weekDates.filter((d) => d !== date).map((d) => (
          <label key={d} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px", borderRadius: 999, border: "1px solid var(--border)", background: alsoDays.includes(d) ? "var(--accent-dim)" : "var(--panel)", fontSize: 12, cursor: "pointer" }}>
            <input type="checkbox" checked={alsoDays.includes(d)} onChange={(e) => setAlsoDays((a) => (e.target.checked ? [...a, d] : a.filter((x) => x !== d)))} />
            {label(d)}
          </label>
        ))}
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button style={primaryBtn} onClick={save} disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add to roster"}</button>
        <button style={secondaryBtn} onClick={onClose}>Cancel</button>
        {editing && (
          <button
            style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)", marginLeft: "auto" }}
            onClick={() => showConfirm(`Remove ${editing.patrolmanName || "this patrolman"} from ${editing.run} on ${editing.date}?`, async () => {
              const r = await persistRoster("remove", { id: editing.id });
              if (r?.ok) { showToast("Roster entry removed."); onClose(); } else setError("Couldn't remove — try again.");
            })}
          >
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

// Select shifts on the Control Room Schedule: tick roster entries, then
// give them to another patrolman, move them to another region, or remove
// them. Saved one at a time (each reads the latest roster on the server).
function RosterBulkBar({ picked, setPicked, weekEntries, zones, patrolmen, persistRoster, showConfirm, onDone }) {
  const showToast = useToast();
  const [who, setWho] = useState("");
  const [region, setRegion] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = weekEntries.filter((e) => picked.includes(e.id));

  async function apply(label, change) {
    setBusy(true);
    let failed = 0;
    for (const e of chosen) {
      const r = change === "remove" ? await persistRoster("remove", { id: e.id }) : await persistRoster("update", { id: e.id, entry: { ...e, ...change } });
      if (!r?.ok) failed++;
    }
    setBusy(false);
    setPicked([]);
    showToast(failed ? `${chosen.length - failed} done, ${failed} couldn't be saved — try again.` : `${label} ${chosen.length} roster entr${chosen.length === 1 ? "y" : "ies"}.`, failed ? "error" : undefined);
  }

  const small = { ...secondaryBtn, padding: "6px 10px", fontSize: 12 };
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 12, border: "2px solid var(--navy)", borderRadius: 10, background: "var(--panel)" }}>
      <b style={{ fontSize: 13 }}>{chosen.length} selected</b>
      <button style={small} onClick={() => setPicked(weekEntries.map((e) => e.id))}>Select all this week</button>
      <button style={small} onClick={() => setPicked([])}>Clear</button>
      <span style={{ flex: 1 }} />
      <select value={who} onChange={(e) => setWho(e.target.value)} style={{ ...selectStyle, width: 190 }}>
        <option value="">Give to patrolman…</option>
        {patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName}</option>)}
      </select>
      <button
        style={small}
        disabled={busy || !who || !chosen.length}
        onClick={() => {
          const a = patrolmen.find((p) => p.loginName === who);
          if (a) apply(`Gave ${a.displayName}`, { patrolmanLoginName: a.loginName, patrolmanName: a.displayName, contactNumber: a.contactNumber || "", securityLicenceNumber: a.securityLicenceNumber || "" });
        }}
      >
        Reassign
      </button>
      <select value={region} onChange={(e) => setRegion(e.target.value)} style={{ ...selectStyle, width: 150 }}>
        <option value="">Move to region…</option>
        {zones.map((z) => <option key={z} value={z}>{z}</option>)}
      </select>
      <button style={small} disabled={busy || !region || !chosen.length} onClick={() => apply(`Moved to ${region}:`, { run: region })}>Move</button>
      <button
        style={{ ...small, color: "var(--breach)", borderColor: "var(--breach)" }}
        disabled={busy || !chosen.length}
        onClick={() => showConfirm(`Remove ${chosen.length} roster entr${chosen.length === 1 ? "y" : "ies"}?`, () => apply("Removed", "remove"))}
      >
        Remove
      </button>
      <button style={small} onClick={onDone}>Done</button>
      {busy && <span style={{ fontSize: 12, color: "var(--text-dim)" }}>Saving…</span>}
    </div>
  );
}

// Copy week on the Control Room Schedule: this week's roster entries to the
// same days of the next 1–4 weeks, in one save. Entries already there (same
// day, region and patrolman) aren't doubled up.
function CopyRosterWeek({ weekDates, weekEntries, roster, persistRoster, onClose }) {
  const showToast = useToast();
  const [weeks, setWeeks] = useState(1);
  const [busy, setBusy] = useState(false);
  const keyOf = (r) => `${r.date}|${String(r.run || "").toLowerCase()}|${String(r.patrolmanName || "").toLowerCase()}`;

  async function copy() {
    const existing = new Set(roster.map(keyOf));
    const rows = [];
    for (let w = 1; w <= weeks; w++) {
      for (const e of weekEntries) {
        const { id, ...rest } = e;
        const row = { ...rest, date: dateOnlyISO(addDays(new Date(`${e.date}T00:00:00`), 7 * w)) };
        if (!existing.has(keyOf(row))) rows.push(row);
      }
    }
    if (!rows.length) { showToast("Nothing to copy — those weeks already have these entries."); onClose(); return; }
    setBusy(true);
    const r = await persistRoster("importRows", { rows });
    setBusy(false);
    if (!r?.ok) { showToast("Couldn't copy — try again.", "error"); return; }
    showToast(`Copied ${rows.length} roster entr${rows.length === 1 ? "y" : "ies"} to the next ${weeks === 1 ? "week" : `${weeks} weeks`}.`);
    onClose();
  }

  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: 12, border: "1px solid var(--border)", borderRadius: 10, background: "var(--panel)" }}>
      <span style={{ fontSize: 13 }}>
        Copy this week&rsquo;s <b>{weekEntries.length}</b> roster entr{weekEntries.length === 1 ? "y" : "ies"} ({weekDates[0]} – {weekDates[6]}) to the next
      </span>
      <select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} style={{ ...selectStyle, width: 110 }}>
        {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} week{n > 1 ? "s" : ""}</option>)}
      </select>
      <button style={primaryBtn} disabled={busy || !weekEntries.length} onClick={copy}>{busy ? "Copying…" : "Copy"}</button>
      <button style={secondaryBtn} onClick={onClose}>Cancel</button>
    </div>
  );
}

// Dispatch Board: literally the same Board / NewJobForm / JobDetailOperator
// components OperatorView uses, with the same selection/sub-tab pattern —
// no new dispatch logic, just a new place to reach it from.
function ControlRoomDispatchBoard({ jobs, persist, roster, sites, persistSites, zones, patrolmen, providers, session, now, companyName, logoUrl, monitoringCompanies, bureaus }) {
  const [subTab, setSubTab] = useState("board");
  const [selectedId, setSelectedId] = useState(null);
  const [selectedArchivedJob, setSelectedArchivedJob] = useState(null);
  const selected = jobs.find((j) => j.id === selectedId) || (selectedArchivedJob?.id === selectedId ? selectedArchivedJob : null);
  function selectJob(id, archivedJob) {
    setSelectedId(id);
    setSelectedArchivedJob(archivedJob || null);
  }
  function goSub(id) {
    setSubTab(id);
    selectJob(null);
  }
  const pills = [["board", "Active jobs"], ["new", "+ New job"], ["scheduled", "Scheduled"], ["cancelled", "Cancelled"], ["closed", "Closed"]];
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        {pills.map(([id, label]) => (
          <button
            key={id}
            onClick={() => goSub(id)}
            style={{
              padding: "7px 14px", borderRadius: 999, border: `1px solid ${subTab === id ? "var(--navy)" : "var(--border)"}`,
              background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)",
              fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "board" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} roster={roster} />}
      {subTab === "scheduled" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="scheduled" roster={roster} persist={persist} session={session} />}
      {subTab === "cancelled" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="cancelled" roster={roster} />}
      {subTab === "closed" && !selected && <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus="emailed" roster={roster} />}
      {(subTab === "board" || subTab === "scheduled" || subTab === "cancelled" || subTab === "closed") && selected && (
        <JobDetailOperator job={selected} jobs={jobs} patrolmen={patrolmen} providers={providers} roster={roster} persist={persist} now={now} session={session} companyName={companyName} logoUrl={logoUrl} onBack={() => selectJob(null)} />
      )}
      {subTab === "new" && (
        <NewJobForm jobs={jobs} sites={sites} persistSites={persistSites} zones={zones} patrolmen={patrolmen} providers={providers} roster={roster} session={session} persist={persist} monitoringCompanies={monitoringCompanies} bureaus={bureaus} onCreated={(id) => { setSubTab("board"); selectJob(id); }} />
      )}
    </div>
  );
}

// Reports: "Logs & Analysis" reuses the existing Logs component as-is.
// "Response Attendance" reuses Board with lockedStatus, same as the
// classic Closed jobs / Cancelled jobs tabs — real data either way. The
// patrol-specific exports (run sheet exceptions/logs, NFC reports,
// downloads) aren't built yet, so that third pill is a labeled preview.
function ControlRoomReports({ jobs, persist, now, companyName, logoUrl, roster, patrolmen, providers, session, responseRate, bureauRates, monitoringRates }) {
  const [subTab, setSubTab] = useState("logs");
  const pills = [["logs", "Logs & Analysis"], ["attendance", "Response Attendance"], ["more", "More reports"]];
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        {pills.map(([id, label]) => (
          <button
            key={id}
            onClick={() => setSubTab(id)}
            style={{
              padding: "7px 14px", borderRadius: 999, border: `1px solid ${subTab === id ? "var(--navy)" : "var(--border)"}`,
              background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)",
              fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "logs" && (
        <Logs jobs={jobs.filter((j) => j.status !== "scheduled")} now={now} role="manager" companyName={companyName} logoUrl={logoUrl} roster={roster} responseRate={responseRate} bureauRates={bureauRates} monitoringRates={monitoringRates} />
      )}
      {subTab === "attendance" && (
        <ControlRoomAttendance jobs={jobs} persist={persist} now={now} roster={roster} patrolmen={patrolmen} providers={providers} session={session} companyName={companyName} logoUrl={logoUrl} />
      )}
      {subTab === "more" && (
        <div style={{ borderRadius: 10, border: "1px dashed var(--border)", padding: 24, color: "var(--text-dim)", fontSize: 12.5, textAlign: "center" }}>
          Run sheet exceptions · Run sheet logs · NFC reports · Run sheet download — coming soon.
        </div>
      )}
    </div>
  );
}

function ControlRoomAttendance({ jobs, persist, now, roster, patrolmen, providers, session, companyName, logoUrl }) {
  const [status, setStatus] = useState("emailed");
  const [selectedId, setSelectedId] = useState(null);
  const [selectedArchivedJob, setSelectedArchivedJob] = useState(null);
  const selected = jobs.find((j) => j.id === selectedId) || (selectedArchivedJob?.id === selectedId ? selectedArchivedJob : null);
  function selectJob(id, archivedJob) {
    setSelectedId(id);
    setSelectedArchivedJob(archivedJob || null);
  }
  return (
    <div>
      {!selected && (
        <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          {[["emailed", "Closed jobs"], ["cancelled", "Cancelled jobs"]].map(([id, label]) => (
            <button
              key={id}
              onClick={() => { setStatus(id); selectJob(null); }}
              style={{
                padding: "6px 12px", borderRadius: 7, border: `1px solid ${status === id ? "var(--navy)" : "var(--border)"}`,
                background: status === id ? "var(--navy)" : "var(--panel)", color: status === id ? "#fff" : "var(--text)",
                fontSize: 12, fontWeight: 600, cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {!selected
        ? <Board jobs={jobs} now={now} onSelect={selectJob} lockedStatus={status} roster={roster} />
        : <JobDetailOperator job={selected} jobs={jobs} patrolmen={patrolmen} providers={providers} roster={roster} persist={persist} now={now} session={session} companyName={companyName} logoUrl={logoUrl} onBack={() => selectJob(null)} />}
    </div>
  );
}

// Staff: the real account list and "create a login" flow are just the
// existing AccountsManager, reused as-is. Licenses/compliance tracking is
// net-new and isn't stored anywhere yet, so it stays a labeled preview
// until that's actually built.
function ControlRoomStaff({ accounts, setAccounts, zones, session, logoUrl, persistLogo, companyName, persistCompanyName }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <AccountsManager accounts={accounts} setAccounts={setAccounts} zones={zones} session={session} logoUrl={logoUrl} persistLogo={persistLogo} companyName={companyName} persistCompanyName={persistCompanyName} />
      <div style={{ borderRadius: 10, border: "1px dashed var(--border)", padding: 18, color: "var(--text-dim)", fontSize: 12.5, textAlign: "center" }}>
        Preview — security licenses, driver's licenses and compliance expiry tracking per staff member aren't stored yet. This section will grow here once that's built.
      </div>
    </div>
  );
}

function makeIncidentTemplateId() {
  return `tpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// value is what's actually stored on a question (and on every template
// already saved) — never renamed, so existing templates keep working.
// label/icon are purely how it's presented, matching Guard Platform's own
// type picker. "Multiple photos" has no Guard Platform equivalent (their
// "Photo" type may already allow more than one) — kept anyway since it's
// a real, useful distinction once this is patrolman-facing.
const INCIDENT_QUESTION_TYPES = [
  { value: "Text answer", label: "Short answer", icon: Pencil },
  { value: "Long answer", label: "Long answer", icon: FileText },
  { value: "Yes / No", label: "Yes / No", icon: CheckSquare },
  { value: "Multiple choice", label: "Pick one", icon: Circle },
  { value: "Number", label: "Number", icon: Hash },
  { value: "Date", label: "Date", icon: CalendarDays },
  { value: "Time", label: "Time", icon: Clock },
  { value: "Photo", label: "Photo", icon: Camera },
  { value: "Multiple photos", label: "Multiple photos", icon: ImageIcon },
  { value: "Heading / instructions", label: "Heading / instructions", icon: Pin },
];
function incidentQuestionTypeMeta(value) {
  return INCIDENT_QUESTION_TYPES.find((t) => t.value === value) || INCIDENT_QUESTION_TYPES[0];
}
// Every question gets its own fresh options array — sharing one across
// questions would mean editing one question's choices silently edits them
// all. "options" is only shown/used when type is "Multiple choice".
// "Heading / instructions" isn't really a question (no answer, never
// required) — it's a plain section break in a longer form.
// followUpYes/followUpNo only apply to "Yes / No" — a question that must
// be answered the moment that branch is picked (see IncidentFormPreview),
// e.g. "Were all doors locked?" No -> "Which door(s) were left unlocked?"
function makeBlankIncidentQuestion() {
  return {
    text: "", type: INCIDENT_QUESTION_TYPES[0].value, options: ["", ""], instructions: "", required: false,
    followUpYes: { enabled: false, prompt: "" }, followUpNo: { enabled: false, prompt: "" },
  };
}

// Two sub-tabs, matching Guard Platform's own Incident page (minus Shift
// log, scoped out of this round): the real reports patrolmen/providers
// submit from the field, and the pre-existing custom checklist template
// builder (Site forms) — still Dan-only/build-management-only, unrelated
// to report submission.
function ControlRoomIncidentManager({ incidentTemplates, persistIncidentTemplates, permanentPatrolSites }) {
  const [subTab, setSubTab] = useState("reports");
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
        {[["reports", "Incident reports"], ["forms", "Site forms"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setSubTab(id)}
            style={{
              padding: "7px 14px", borderRadius: 999, border: `1px solid ${subTab === id ? "var(--navy)" : "var(--border)"}`,
              background: subTab === id ? "var(--navy)" : "var(--panel)", color: subTab === id ? "#fff" : "var(--text)",
              fontSize: 12.5, fontWeight: 600, cursor: "pointer",
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "reports" && <IncidentReportsReview permanentPatrolSites={permanentPatrolSites} />}
      {subTab === "forms" && (
        <IncidentSiteForms incidentTemplates={incidentTemplates} persistIncidentTemplates={persistIncidentTemplates} permanentPatrolSites={permanentPatrolSites} />
      )}
    </div>
  );
}

const INCIDENT_STATUS_META = {
  to_review: { label: "To review", color: "var(--warn)" },
  reviewed: { label: "Reviewed", color: "var(--ok)" },
  sent: { label: "Sent to customer", color: "var(--info)" },
};
const INCIDENT_SEVERITY_COLOR = { Low: "var(--text-dim)", Medium: "var(--warn)", High: "var(--breach)", Critical: "var(--breach)" };

// Real reports patrolmen/providers submit via IncidentReportModal — list +
// review, same filter-bar shape as Guard Platform's own Incidents page
// (customer/site/guard dropdowns left out of this first pass — there's no
// real volume yet to make picking from a dropdown worth it over the plain
// search box; worth adding once reports are actually flowing in).
function IncidentReportsReview({ permanentPatrolSites }) {
  const [reports, setReports] = useState(null);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  async function load() {
    try {
      setReports(await fetchIncidentReports());
      setError("");
    } catch (e) {
      setError("Couldn't load incident reports.");
    }
  }
  useEffect(() => { load(); }, []);

  if (reports === null) return <Empty text={error || "Loading incident reports…"} />;

  const q = search.trim().toLowerCase();
  const filtered = reports
    .filter((r) => !statusFilter || r.status === statusFilter)
    .filter((r) => !categoryFilter || r.category === categoryFilter)
    .filter((r) => !dateFrom || r.reportedAt >= dateFrom)
    .filter((r) => !dateTo || r.reportedAt <= `${dateTo}T23:59:59`)
    .filter((r) => !q || [r.id, r.siteName, r.summary, r.reporterName].some((v) => (v || "").toLowerCase().includes(q)))
    .sort((a, b) => new Date(b.reportedAt) - new Date(a.reportedAt));

  const selected = reports.find((r) => r.id === selectedId);
  if (selected) {
    return (
      <IncidentReportDetail
        report={selected}
        onBack={() => setSelectedId(null)}
        onChanged={(updated) => setReports((rs) => rs.map((r) => (r.id === updated.id ? updated : r)))}
      />
    );
  }

  const toReviewCount = reports.filter((r) => r.status === "to_review").length;

  return (
    <div>
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>Incidents</div>
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{toReviewCount} report{toReviewCount === 1 ? "" : "s"} to review</div>
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap", marginBottom: 16, padding: 12, borderRadius: 8, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
        <Field label="From" style={{ marginBottom: 0 }}><input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 150 }} /></Field>
        <Field label="To" style={{ marginBottom: 0 }}><input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 150 }} /></Field>
        <Field label="Status" style={{ marginBottom: 0 }}>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 150 }}>
            <option value="">All</option>
            {Object.entries(INCIDENT_STATUS_META).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
          </select>
        </Field>
        <Field label="Category" style={{ marginBottom: 0 }}>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 170 }}>
            <option value="">All</option>
            {INCIDENT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Search" style={{ marginBottom: 0, flex: "1 1 180px" }}>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Words, guard, INC-…" style={{ ...selectStyle, background: "var(--panel)" }} />
        </Field>
      </div>

      {error && <div style={{ color: "var(--breach)", fontSize: 12.5, marginBottom: 12 }}>{error}</div>}
      {filtered.length === 0 ? (
        <Empty text={reports.length === 0 ? "No incident reports yet." : "No reports match these filters."} />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {filtered.map((r) => {
            const meta = INCIDENT_STATUS_META[r.status] || { label: r.status, color: "var(--text-dim)" };
            return (
              <div key={r.id} onClick={() => setSelectedId(r.id)} style={{ padding: "12px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)", cursor: "pointer" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                  <div style={{ fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--text-dim)", width: 96, flexShrink: 0 }}>
                    <div>{r.id}</div>
                    <div style={{ fontSize: 10, marginTop: 2 }}>{fmtDateTime(r.reportedAt)}</div>
                  </div>
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{r.summary}</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                      {r.siteName || "No site given"} · {r.category}{r.photos?.length ? ` · ${r.photos.length} photo${r.photos.length === 1 ? "" : "s"}` : ""}
                    </div>
                  </div>
                  <span style={{ fontSize: 10.5, fontWeight: 700, color: INCIDENT_SEVERITY_COLOR[r.severity] || "var(--text-dim)", width: 60 }}>{r.severity}</span>
                  <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: meta.color, border: `1px solid ${meta.color}55`, background: `${meta.color}18`, padding: "3px 8px", borderRadius: 20, flexShrink: 0 }}>{meta.label}</span>
                  <div style={{ fontSize: 11, color: "var(--text-dim)", width: 110, textAlign: "right", flexShrink: 0 }}>{r.reporterName}</div>
                  <ChevronRight size={15} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function IncidentReportDetail({ report, onBack, onChanged }) {
  const [status, setStatus] = useState(report.status);
  const [severity, setSeverity] = useState(report.severity);
  const [category, setCategory] = useState(report.category);
  const [reviewNotes, setReviewNotes] = useState(report.reviewNotes || "");
  const [busy, setBusy] = useState(false);
  const showToast = useToast();

  const hasChanges = status !== report.status || severity !== report.severity || category !== report.category || reviewNotes !== (report.reviewNotes || "");

  async function save() {
    setBusy(true);
    try {
      const updated = await reviewIncidentReport(report.id, { status, severity, category, reviewNotes });
      onChanged(updated);
      showToast("Report updated.");
    } catch (err) {
      showToast(err.message || "Couldn't save — try again.", "error");
    }
    setBusy(false);
  }

  return (
    <div style={{ maxWidth: 640 }}>
      <button onClick={onBack} style={backBtn}><ArrowLeft size={13} /> Back to list</button>
      <SectionTitle icon={AlertTriangle} title={`${report.id} — ${report.summary}`} small />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 14 }}>
        {fmtDateTime(report.reportedAt)} · Reported by {report.reporterName} ({report.reporterRole}){report.siteName ? ` · ${report.siteName}` : ""}
      </div>

      {report.details && <div style={{ fontSize: 13, marginBottom: 14, whiteSpace: "pre-wrap" }}>{report.details}</div>}

      {report.locationName && (
        <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 14, display: "flex", alignItems: "center", gap: 6 }}>
          <MapPin size={13} /> {report.locationName}
        </div>
      )}

      {report.photos?.length > 0 && (
        <div style={{ marginBottom: 18 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", marginBottom: 8 }}>Photos</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {report.photos.map((p, i) => (
              <img
                key={i} src={p.dataUrl} alt="" onClick={() => p.originalPath && openOriginalPhoto(p.originalPath, showToast)}
                style={{ width: 96, height: 96, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", cursor: p.originalPath ? "pointer" : "default" }}
                title={p.originalPath ? "View original" : ""}
              />
            ))}
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 12 }}>
        <Field label="Category" style={{ flex: 1 }}>
          <select value={category} onChange={(e) => setCategory(e.target.value)} style={selectStyle}>
            {INCIDENT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Severity" style={{ flex: 1 }}>
          <select value={severity} onChange={(e) => setSeverity(e.target.value)} style={selectStyle}>
            {INCIDENT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </Field>
        <Field label="Status" style={{ flex: 1 }}>
          <select value={status} onChange={(e) => setStatus(e.target.value)} style={selectStyle}>
            {Object.entries(INCIDENT_STATUS_META).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Review notes"><UpperTextarea rows={3} value={reviewNotes} onChange={setReviewNotes} style={{ ...selectStyle, resize: "vertical", fontFamily: "var(--sans)" }} /></Field>

      <button disabled={!hasChanges || busy} onClick={save} style={{ ...primaryBtn, opacity: hasChanges && !busy ? 1 : 0.4, cursor: hasChanges && !busy ? "pointer" : "not-allowed" }}>
        <CheckCircle2 size={14} /> {busy ? "Saving…" : "Save changes"}
      </button>
      {report.reviewedAt && (
        <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 10 }}>Last reviewed {fmtDateTime(report.reviewedAt)} by {report.reviewedByName}</div>
      )}
    </div>
  );
}

// Build and manage custom incident report templates — real storage (see
// INCIDENT_TEMPLATES_KEY), Dan-only for now like the rest of this pilot.
// Nothing patrolman-facing reads these yet: this is the build/manage side
// only, same deliberate scoping as the rest of this Control Room pilot —
// no changes to the real patrolman app.
function IncidentSiteForms({ incidentTemplates, persistIncidentTemplates, permanentPatrolSites }) {
  const blank = { name: "", description: "", questions: [makeBlankIncidentQuestion()], siteIds: [] };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [formTab, setFormTab] = useState("questions");
  // null = no picker open; "new" = picking the type for a question about
  // to be added; a number = changing an existing question's type (its index).
  const [typePickerFor, setTypePickerFor] = useState(null);
  const [error, setError] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  function setQuestion(i, patch) {
    setForm((f) => ({ ...f, questions: f.questions.map((q, idx) => (idx === i ? { ...q, ...patch } : q)) }));
  }
  function pickType(value) {
    if (typePickerFor === "new") {
      setForm((f) => ({ ...f, questions: [...f.questions, { ...makeBlankIncidentQuestion(), type: value }] }));
    } else if (typeof typePickerFor === "number") {
      setQuestion(typePickerFor, { type: value });
    }
    setTypePickerFor(null);
  }
  function removeQuestion(i) { setForm((f) => ({ ...f, questions: f.questions.filter((_, idx) => idx !== i) })); }
  function moveQuestion(i, dir) {
    setForm((f) => {
      const j = i + dir;
      if (j < 0 || j >= f.questions.length) return f;
      const questions = [...f.questions];
      [questions[i], questions[j]] = [questions[j], questions[i]];
      return { ...f, questions };
    });
  }
  function setQuestionOption(qIndex, optIndex, value) {
    setForm((f) => ({
      ...f,
      questions: f.questions.map((q, idx) => (idx === qIndex ? { ...q, options: q.options.map((o, oi) => (oi === optIndex ? value : o)) } : q)),
    }));
  }
  function addQuestionOption(qIndex) {
    setForm((f) => ({ ...f, questions: f.questions.map((q, idx) => (idx === qIndex ? { ...q, options: [...q.options, ""] } : q)) }));
  }
  function removeQuestionOption(qIndex, optIndex) {
    setForm((f) => ({ ...f, questions: f.questions.map((q, idx) => (idx === qIndex ? { ...q, options: q.options.filter((_, oi) => oi !== optIndex) } : q)) }));
  }
  function toggleSite(id) {
    setForm((f) => ({ ...f, siteIds: f.siteIds.includes(id) ? f.siteIds.filter((x) => x !== id) : [...f.siteIds, id] }));
  }

  function startNew() { setEditingId(null); setForm(blank); setFormTab("questions"); setTypePickerFor(null); setError(""); setShowForm(true); }
  function startEdit(t) {
    setEditingId(t.id);
    // Templates saved before options/instructions/required existed won't
    // have those fields — backfill so editing them doesn't break.
    const questions = t.questions?.length
      ? t.questions.map((q) => ({
          ...q, options: q.options?.length ? q.options : ["", ""], instructions: q.instructions || "", required: !!q.required,
          followUpYes: q.followUpYes || { enabled: false, prompt: "" }, followUpNo: q.followUpNo || { enabled: false, prompt: "" },
        }))
      : [makeBlankIncidentQuestion()];
    setForm({ name: t.name || "", description: t.description || "", questions, siteIds: t.siteIds || [] });
    setFormTab("questions");
    setTypePickerFor(null);
    setError("");
    setShowForm(true);
  }
  function cancel() { setShowForm(false); setEditingId(null); setForm(blank); setTypePickerFor(null); setError(""); }

  async function save() {
    setError("");
    const name = form.name.trim();
    if (!name) { setError("Form name is required."); return; }
    const questions = [];
    for (const q of form.questions) {
      const text = q.text.trim();
      if (!text) continue;
      const base = { text, type: q.type, instructions: q.instructions.trim(), required: q.type === "Heading / instructions" ? false : !!q.required };
      if (q.type === "Multiple choice") {
        const options = q.options.map((o) => o.trim()).filter(Boolean);
        if (options.length < 2) { setError(`"${text}" needs at least 2 answer options.`); return; }
        questions.push({ ...base, options });
      } else if (q.type === "Yes / No") {
        if (q.followUpYes.enabled && !q.followUpYes.prompt.trim()) { setError(`"${text}" — the follow-up question for "Yes" needs its own text.`); return; }
        if (q.followUpNo.enabled && !q.followUpNo.prompt.trim()) { setError(`"${text}" — the follow-up question for "No" needs its own text.`); return; }
        questions.push({
          ...base,
          followUpYes: { enabled: q.followUpYes.enabled, prompt: q.followUpYes.prompt.trim() },
          followUpNo: { enabled: q.followUpNo.enabled, prompt: q.followUpNo.prompt.trim() },
        });
      } else {
        questions.push(base);
      }
    }
    if (!questions.length) { setError("Add at least one question."); return; }
    const record = { name, description: form.description.trim(), questions, siteIds: form.siteIds };
    if (editingId) {
      const ok = await persistIncidentTemplates("update", { id: editingId, record });
      if (ok) { showToast("Form updated."); cancel(); } else showToast("Couldn't save — try again.", "error");
    } else {
      const ok = await persistIncidentTemplates("add", { record: { ...record, id: makeIncidentTemplateId(), createdAt: new Date().toISOString() } });
      if (ok) { showToast(`"${name}" created.`); cancel(); } else showToast("Couldn't create — try again.", "error");
    }
  }

  function remove(t) {
    showConfirm(`Delete "${t.name}"? This can't be undone.`, async () => {
      const ok = await persistIncidentTemplates("remove", { id: t.id });
      if (ok) { if (editingId === t.id) cancel(); showToast("Form deleted."); }
      else showToast("Couldn't delete — try again.", "error");
    });
  }

  function siteNames(siteIds) {
    if (!siteIds?.length) return "Not assigned to any site yet";
    const names = siteIds.map((id) => permanentPatrolSites.find((s) => s.id === id)?.name).filter(Boolean);
    return names.length ? `Assigned to ${names.join(", ")}` : "Not assigned to any site yet";
  }

  // The dashed "Choose a type…" row, expanding into a tile grid — used
  // both to pick a brand-new question's type and to change an existing
  // one's, matching Guard Platform's own picker.
  function TypeGrid({ onPick }) {
    return (
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: 8, padding: 10, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)" }}>
        {INCIDENT_QUESTION_TYPES.map(({ value, label, icon: Icon }) => (
          <button key={value} onClick={() => onPick(value)} style={{ display: "flex", alignItems: "center", gap: 7, padding: "8px 10px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel)", fontSize: 12, cursor: "pointer", textAlign: "left" }}>
            <Icon size={14} color="var(--text-dim)" /> {label}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div>
      <div style={{ padding: "10px 14px", borderRadius: 8, background: "#FFFBEB", border: "1px solid var(--warn)", color: "#92400E", fontSize: 12, marginBottom: 18 }}>
        Forms you create here are stored for real. Patrolmen can't see or submit them yet — that side isn't built, so this is build/management only for now.
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <SectionTitle icon={AlertTriangle} title="Your forms" small />
        {!showForm && <button style={primaryBtn} onClick={startNew}><FileText size={14} /> New form</button>}
      </div>

      {incidentTemplates.length === 0 && !showForm && (
        <div style={{ borderRadius: 10, border: "1px dashed var(--border)", padding: 30, color: "var(--text-dim)", fontSize: 12.5, textAlign: "center", marginBottom: 20 }}>
          No forms yet — click "New form" to build your first one.
        </div>
      )}

      {incidentTemplates.length > 0 && !showForm && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 20 }}>
          {incidentTemplates.map((t) => (
            <div key={t.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "12px 14px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 13.5 }}>{t.name}</div>
                <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 2 }}>
                  {t.questions?.length || 0} question{(t.questions?.length || 0) === 1 ? "" : "s"} · {siteNames(t.siteIds)}
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                <button style={{ ...secondaryBtn, padding: "7px 12px" }} onClick={() => startEdit(t)}>Edit</button>
                <button style={{ ...secondaryBtn, padding: "7px 12px", color: "var(--breach)", borderColor: "var(--breach)" }} onClick={() => remove(t)}>Delete</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showForm && (
        <div style={{ maxWidth: 680 }}>
          <SectionTitle icon={FileText} title={editingId ? "Edit form" : "New form"} small />
          <div style={{ display: "flex", gap: 12 }}>
            <Field label="Form name" style={{ flex: 1 }}><input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Night Lock-up Checklist" style={selectStyle} /></Field>
            <Field label="Description (shown to guards)" style={{ flex: 1 }}><input value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="e.g. Fill in at the end of every night shift" style={selectStyle} /></Field>
          </div>

          <div style={{ display: "flex", gap: 18, borderBottom: "1px solid var(--border)", marginTop: 10, marginBottom: 16 }}>
            {[["questions", "Questions"], ["preview", "Preview (what the guard sees)"]].map(([id, label]) => (
              <button
                key={id}
                onClick={() => setFormTab(id)}
                style={{ background: "none", border: "none", borderBottom: `2px solid ${formTab === id ? "var(--navy)" : "transparent"}`, color: formTab === id ? "var(--text)" : "var(--text-dim)", fontWeight: formTab === id ? 700 : 500, fontSize: 13, padding: "0 0 8px", cursor: "pointer" }}
              >
                {label}
              </button>
            ))}
          </div>

          {formTab === "questions" && (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 10 }}>
                {form.questions.map((q, i) => {
                  const meta = incidentQuestionTypeMeta(q.type);
                  const Icon = meta.icon;
                  return (
                    <div key={i} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                        <button onClick={() => setTypePickerFor(typePickerFor === i ? null : i)} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 9px", borderRadius: 999, border: "1px solid var(--border)", background: "var(--panel-alt)", fontSize: 11, fontWeight: 600, color: "var(--text-dim)", cursor: "pointer" }}>
                          <Icon size={12} /> {meta.label}
                        </button>
                        <div style={{ flex: 1 }} />
                        <button onClick={() => moveQuestion(i, -1)} disabled={i === 0} title="Move up" style={{ background: "none", border: "1px solid var(--border)", borderRadius: 6, padding: 4, color: i === 0 ? "var(--text-dim)" : "var(--text)", cursor: i === 0 ? "default" : "pointer" }}><ChevronUp size={14} /></button>
                        <button onClick={() => moveQuestion(i, 1)} disabled={i === form.questions.length - 1} title="Move down" style={{ background: "none", border: "1px solid var(--border)", borderRadius: 6, padding: 4, color: i === form.questions.length - 1 ? "var(--text-dim)" : "var(--text)", cursor: i === form.questions.length - 1 ? "default" : "pointer" }}><ChevronDown size={14} /></button>
                        <button
                          onClick={() => removeQuestion(i)}
                          disabled={form.questions.length === 1}
                          title="Delete"
                          style={{ ...secondaryBtn, padding: "4px 10px", fontSize: 11.5, color: form.questions.length === 1 ? "var(--text-dim)" : "var(--breach)", borderColor: form.questions.length === 1 ? "var(--border)" : "var(--breach)", cursor: form.questions.length === 1 ? "default" : "pointer" }}
                        >
                          Delete
                        </button>
                      </div>

                      {typePickerFor === i ? (
                        <TypeGrid onPick={pickType} />
                      ) : (
                        <>
                          <input
                            value={q.text}
                            onChange={(e) => setQuestion(i, { text: e.target.value })}
                            placeholder={q.type === "Heading / instructions" ? "Heading text" : "e.g. Were all external doors locked?"}
                            style={{ ...selectStyle, width: "100%", marginBottom: 8 }}
                          />
                          <input
                            value={q.instructions}
                            onChange={(e) => setQuestion(i, { instructions: e.target.value })}
                            placeholder={q.type === "Heading / instructions" ? "Body text shown under the heading (optional)" : "Extra instructions (optional)"}
                            style={{ ...selectStyle, width: "100%", marginBottom: 8 }}
                          />
                          {q.type === "Multiple choice" && (
                            <div style={{ marginBottom: 8, paddingLeft: 4, display: "flex", flexDirection: "column", gap: 6 }}>
                              <div style={{ fontSize: 11, color: "var(--text-dim)" }}>Answer options</div>
                              {q.options.map((opt, oi) => (
                                <div key={oi} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                                  <input
                                    value={opt}
                                    onChange={(e) => setQuestionOption(i, oi, e.target.value)}
                                    placeholder={`Option ${oi + 1}`}
                                    style={{ ...selectStyle, flex: 1 }}
                                  />
                                  <button
                                    onClick={() => removeQuestionOption(i, oi)}
                                    disabled={q.options.length <= 2}
                                    title="Remove option"
                                    style={{ background: "none", border: "none", color: q.options.length <= 2 ? "var(--text-dim)" : "var(--breach)", cursor: q.options.length <= 2 ? "default" : "pointer", padding: 6 }}
                                  >
                                    <X size={13} />
                                  </button>
                                </div>
                              ))}
                              <button style={{ ...secondaryBtn, alignSelf: "flex-start", padding: "5px 10px", fontSize: 11.5 }} onClick={() => addQuestionOption(i)}>+ Add option</button>
                            </div>
                          )}
                          {q.type === "Yes / No" && (
                            <div style={{ marginBottom: 8, paddingLeft: 4, display: "flex", flexDirection: "column", gap: 8 }}>
                              <div style={{ fontSize: 11, color: "var(--text-dim)" }}>Follow-up questions (optional) — shown and required the moment that answer is picked</div>
                              {[["followUpYes", "Yes"], ["followUpNo", "No"]].map(([key, label]) => (
                                <div key={key} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, cursor: "pointer" }}>
                                    <input
                                      type="checkbox"
                                      checked={q[key].enabled}
                                      onChange={(e) => setQuestion(i, { [key]: { ...q[key], enabled: e.target.checked } })}
                                    /> If answered "{label}", ask a follow-up question
                                  </label>
                                  {q[key].enabled && (
                                    <input
                                      value={q[key].prompt}
                                      onChange={(e) => setQuestion(i, { [key]: { ...q[key], prompt: e.target.value } })}
                                      placeholder={label === "Yes" ? "e.g. Which doors were left unlocked?" : "e.g. Why wasn't this required?"}
                                      style={{ ...selectStyle, marginLeft: 22, width: "calc(100% - 22px)" }}
                                    />
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          {q.type !== "Heading / instructions" && (
                            <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, cursor: "pointer" }}>
                              <input type="checkbox" checked={q.required} onChange={(e) => setQuestion(i, { required: e.target.checked })} /> Must be answered
                            </label>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>

              {typePickerFor === "new" ? (
                <div style={{ marginBottom: 18 }}><TypeGrid onPick={pickType} /></div>
              ) : (
                <button style={{ ...secondaryBtn, marginBottom: 18 }} onClick={() => setTypePickerFor("new")}>+ Add question</button>
              )}

              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-dim)", margin: "0 0 8px" }}>Assign to sites</div>
              {permanentPatrolSites.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 18 }}>No Permanent Patrol Sites yet — add some first, then come back to assign this form.</div>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
                  {permanentPatrolSites.map((s) => (
                    <label key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "6px 12px", borderRadius: 999, border: "1px solid var(--border)", background: form.siteIds.includes(s.id) ? "var(--accent-dim)" : "var(--panel)", fontSize: 12, cursor: "pointer" }}>
                      <input type="checkbox" checked={form.siteIds.includes(s.id)} onChange={() => toggleSite(s.id)} />
                      {s.name}
                    </label>
                  ))}
                </div>
              )}
              <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 18 }}>Only patrolmen rostered to these sites will see this form, once that side is built.</div>
            </>
          )}

          {formTab === "preview" && (
            <IncidentFormPreview name={form.name} description={form.description} questions={form.questions} />
          )}

          {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 12 }}>{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button style={secondaryBtn} onClick={cancel}>Cancel</button>
            <button style={primaryBtn} onClick={save}>{editingId ? "Save changes" : "Create form"}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// Read-only-ish mock of what a patrolman would eventually see — local
// state only, nothing here is saved or submitted anywhere (that side
// still isn't built — see the banner above).
function IncidentFormPreview({ name, description, questions }) {
  const [answers, setAnswers] = useState({});
  function setAnswer(i, value) { setAnswers((a) => ({ ...a, [i]: value })); }

  return (
    <div style={{ maxWidth: 480, padding: 16, borderRadius: 10, border: "1px solid var(--border)", background: "var(--panel-alt)", marginBottom: 18 }}>
      <div style={{ fontSize: 15, fontWeight: 700 }}>{name || "Untitled form"}</div>
      {description && <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 2 }}>{description}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 16 }}>
        {questions.filter((q) => q.text.trim()).map((q, i) => {
          if (q.type === "Heading / instructions") {
            return (
              <div key={i}>
                <div style={{ fontSize: 13.5, fontWeight: 700 }}>{q.text}</div>
                {q.instructions && <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 2 }}>{q.instructions}</div>}
              </div>
            );
          }
          return (
            <div key={i}>
              <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 2 }}>{q.text}{q.required && <span style={{ color: "var(--breach)" }}> *</span>}</div>
              {q.instructions && <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 6 }}>{q.instructions}</div>}
              {q.type === "Text answer" && <input value={answers[i] || ""} onChange={(e) => setAnswer(i, e.target.value)} style={{ ...selectStyle, background: "var(--panel)" }} />}
              {q.type === "Long answer" && <UpperTextarea rows={3} value={answers[i] || ""} onChange={(v) => setAnswer(i, v)} style={{ ...selectStyle, background: "var(--panel)", resize: "vertical", fontFamily: "var(--sans)" }} />}
              {q.type === "Number" && <input type="number" value={answers[i] || ""} onChange={(e) => setAnswer(i, e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 140 }} />}
              {q.type === "Date" && <input type="date" value={answers[i] || ""} onChange={(e) => setAnswer(i, e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 170 }} />}
              {q.type === "Time" && <Time24Input value={answers[i] || ""} onChange={(e) => setAnswer(i, e.target.value)} style={{ ...selectStyle, background: "var(--panel)", width: 120 }} />}
              {q.type === "Yes / No" && (
                <>
                  <div style={{ display: "inline-flex", border: "1px solid var(--border)", borderRadius: 7, overflow: "hidden" }}>
                    {["Yes", "No"].map((opt) => (
                      <button key={opt} onClick={() => setAnswer(i, opt)} style={{ padding: "6px 14px", fontSize: 12, fontWeight: 600, border: "none", cursor: "pointer", background: answers[i] === opt ? "var(--navy)" : "var(--panel)", color: answers[i] === opt ? "#fff" : "var(--text)" }}>{opt}</button>
                    ))}
                  </div>
                  {(() => {
                    const followUp = answers[i] === "Yes" ? q.followUpYes : answers[i] === "No" ? q.followUpNo : null;
                    if (!followUp?.enabled) return null;
                    return (
                      <div style={{ marginTop: 8 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{followUp.prompt}<span style={{ color: "var(--breach)" }}> *</span></div>
                        <input value={answers[`${i}-followup`] || ""} onChange={(e) => setAnswer(`${i}-followup`, e.target.value)} style={{ ...selectStyle, background: "var(--panel)" }} />
                      </div>
                    );
                  })()}
                </>
              )}
              {q.type === "Multiple choice" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {q.options.filter(Boolean).map((opt, oi) => (
                    <label key={oi} style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                      <input type="radio" name={`preview-${i}`} checked={answers[i] === opt} onChange={() => setAnswer(i, opt)} /> {opt}
                    </label>
                  ))}
                </div>
              )}
              {(q.type === "Photo" || q.type === "Multiple photos") && (
                <div style={{ width: 88, height: 88, borderRadius: 6, border: "1px dashed var(--border)", background: "var(--panel)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, color: "var(--text-dim)" }}>
                  <Camera size={17} /><span style={{ fontSize: 10 }}>{q.type === "Multiple photos" ? "Add photos" : "Take photo"}</span>
                </div>
              )}
            </div>
          );
        })}
        {questions.filter((q) => q.text.trim()).length === 0 && <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>Add some questions to see the preview.</div>}
      </div>
    </div>
  );
}

/* ---------------------- Patrolman roster import (Excel/CSV) ---------------------- */

const PATROLMAN_IMPORT_FIELDS = [
  { key: "name", match: (h) => h.includes("name") },
  { key: "run", match: (h) => h === "run" || h === "zone" || h.includes("run") || h.includes("zone") },
  // "number" alone would also match "Security Licence Number" — excluded
  // here so that column isn't mistaken for a contact number.
  { key: "contactNumber", match: (h) => h.includes("contact") || h.includes("phone") || h.includes("mobile") || (h.includes("number") && !h.includes("licen")) },
  { key: "securityLicenceNumber", match: (h) => h.includes("licen") },
];

function PatrolmanRosterImport({ accounts, setAccounts, zones }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      if (!rows.length) { setError("That file has no rows to import."); setBusy(false); return; }

      const headers = Object.keys(rows[0]);
      const fieldToHeader = {};
      PATROLMAN_IMPORT_FIELDS.forEach(({ key, match }) => {
        const h = headers.find((h) => match(normalizeHeader(h)));
        if (h) fieldToHeader[key] = h;
      });

      const working = accounts.slice();
      const existingLoginNames = new Set(working.map((a) => a.loginName.toLowerCase()));
      const apiUpdates = [];
      const apiCreates = [];

      let updated = 0;
      let created = 0;
      let skippedMissing = 0;
      let runNotRecognized = 0;

      rows.forEach((row) => {
        const get = (key) => (fieldToHeader[key] ? String(row[fieldToHeader[key]] ?? "").trim() : "");
        const name = get("name");
        if (!name) { skippedMissing++; return; }
        const contactNumber = get("contactNumber");
        const securityLicenceNumber = get("securityLicenceNumber");
        const rawRun = get("run");
        let run = "";
        if (rawRun) {
          const zoneMatch = zones.find((z) => z.toLowerCase() === rawRun.toLowerCase());
          if (zoneMatch) run = zoneMatch;
          else runNotRecognized++;
        }

        const existingIdx = working.findIndex(
          (a) => a.role === "patrolman" && (a.displayName.toLowerCase() === name.toLowerCase() || a.loginName.toLowerCase() === name.toLowerCase())
        );

        if (existingIdx >= 0) {
          const patch = {};
          if (contactNumber) patch.contactNumber = contactNumber;
          if (securityLicenceNumber) patch.securityLicenceNumber = securityLicenceNumber;
          if (run) patch.run = run;
          if (Object.keys(patch).length) {
            working[existingIdx] = { ...working[existingIdx], ...patch };
            apiUpdates.push({ loginName: working[existingIdx].loginName, role: "patrolman", patch });
            updated++;
          }
        } else {
          const slug = name.replace(/[^a-zA-Z0-9]/g, "") || "Patrolman";
          let loginName = slug;
          let n = 2;
          while (existingLoginNames.has(loginName.toLowerCase())) { loginName = `${slug}${n}`; n++; }
          existingLoginNames.add(loginName.toLowerCase());
          const newAccount = {
            loginName,
            role: "patrolman",
            displayName: name,
            run: run || "Unassigned",
            shift: "",
            contactNumber,
            securityLicenceNumber,
            active: true,
          };
          working.push(newAccount);
          apiCreates.push({ ...newAccount, password: "patrol123" });
          created++;
        }
      });

      if (updated || created) {
        await apiBulkUpdateAccounts({ creates: apiCreates, updates: apiUpdates });
        setAccounts(working);
      }
      setResult({ updated, created, runNotRecognized, skippedMissing, total: rows.length });
    } catch (err) {
      setError(err?.message && err.message !== "Failed to fetch"
        ? err.message
        : "Couldn't read that file — make sure it's a valid .xlsx, .xls, or .csv export.");
    }
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 560 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Import patrolman roster from Excel</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
            Columns: Patrolmen Name, Run/Zone, Patrolmen contact number, Security Licence Number (optional). Matches existing patrolmen by name and updates their run, contact number, and licence number; a name that isn't found gets a new login created automatically (default password "patrol123" — reset it from their row below). Run/Zone must match a run you've already added above, or it's left unchanged.
          </div>
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={busy} style={secondaryBtn}>
          <Upload size={13} /> {busy ? "Importing…" : "Choose file"}
        </button>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={handleFile} />
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {result && (
        <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 10 }}>
          {result.updated} existing patrolman{result.updated !== 1 ? "s" : ""} updated, {result.created} new login{result.created !== 1 ? "s" : ""} created (default password "patrol123").
          {result.runNotRecognized > 0 && ` ${result.runNotRecognized} row(s) had a run/zone that doesn't match any existing run — left unchanged.`}
          {result.skippedMissing > 0 && ` ${result.skippedMissing} row(s) skipped (missing name).`}
        </div>
      )}
    </div>
  );
}

function OutcomePhrasesEditor({ outcomePhrases, persistOutcomePhrases }) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");
  const [editText, setEditText] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  async function addPhrase() {
    setError("");
    const phraseText = text.trim().replace(/\s*\n\s*/g, " ");
    if (!phraseText) { setError("Enter the full phrase text."); return; }
    const phraseName = (name.trim() || (phraseText.length > 40 ? `${phraseText.slice(0, 40)}…` : phraseText));
    if (outcomePhrases.some((p) => p.name.toLowerCase() === phraseName.toLowerCase())) { setError("A phrase with that name already exists."); return; }
    const ok = await persistOutcomePhrases("add", { phrase: { id: makePhraseId(), name: phraseName, text: phraseText } });
    if (ok) {
      setName(""); setText("");
      showToast("Standard phrase added.");
    } else {
      showToast("Couldn't save that phrase — check your connection and try again.", "error");
    }
  }

  function removePhrase(p) {
    showConfirm(`Remove this standard phrase?\n\n"${p.name}"`, async () => {
      const ok = await persistOutcomePhrases("remove", { id: p.id });
      if (ok) showToast("Standard phrase removed.");
      else showToast("Couldn't remove that phrase — check your connection and try again.", "error");
    });
  }

  function startEdit(p) {
    setEditingId(p.id);
    setEditName(p.name);
    setEditText(p.text);
  }

  async function saveEdit() {
    const newName = editName.trim();
    const newText = editText.trim().replace(/\s*\n\s*/g, " ");
    if (!newName || !newText) return;
    const editedId = editingId;
    const ok = await persistOutcomePhrases("update", { id: editedId, phrase: { name: newName, text: newText } });
    if (ok) {
      setEditingId(null);
      showToast("Standard phrase updated.");
    } else {
      showToast("Couldn't save that change — check your connection and try again.", "error");
    }
  }

  return (
    <div style={{ marginBottom: 30 }}>
      <SectionTitle icon={CheckCircle2} title="Standard Phrases" />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 12, maxWidth: 560 }}>
        Patrolmen see the short name as a tappable chip — tapping it fills in the full phrase, which they can then edit or add to before submitting.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, maxWidth: 560 }}>
        {outcomePhrases.map((p) => (
          <div key={p.id} style={{ padding: "8px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)" }}>
            {editingId === p.id ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="Short name" style={{ ...selectStyle, padding: "5px 8px", fontSize: 12.5 }} autoFocus />
                <textarea rows={2} value={editText} onChange={(e) => setEditText(e.target.value)} placeholder="Full phrase" style={{ ...selectStyle, resize: "vertical", fontSize: 12.5 }} />
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={saveEdit} style={secondaryBtn}>Save</button>
                  <button onClick={() => setEditingId(null)} style={iconBtn}><X size={13} /></button>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{p.name}</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 2 }}>{p.text}</div>
                </div>
                <button onClick={() => startEdit(p)} title="Edit" style={iconBtn}><RotateCcw size={13} /></button>
                <button onClick={() => removePhrase(p)} title="Delete" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
              </div>
            )}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 560 }}>
        <Field label="Short name (shown to patrolmen as the tappable chip)">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alarm reset" style={selectStyle} />
        </Field>
        <Field label="Full phrase (inserted into the outcome field)">
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Alarm reset, premises secure on departure." style={{ ...selectStyle, resize: "vertical" }} />
        </Field>
        <button onClick={addPhrase} style={{ ...secondaryBtn, alignSelf: "flex-start" }}>Add phrase</button>
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}
    </div>
  );
}

// Four labeled number inputs shared by the org-wide default rate editor
// and each per-item (Bureau/Monitoring company) override editor below —
// same shape either way, just a different rate object and onChange.
function RateFields({ rate, onChange }) {
  function set(field, value) {
    const num = parseFloat(value);
    onChange({ ...rate, [field]: Number.isFinite(num) ? num : 0 });
  }
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
      <Field label="Base rate ($, incl. GST)" style={{ marginBottom: 0 }}>
        <input type="number" step="0.01" min="0" value={rate.baseRate} onChange={(e) => set("baseRate", e.target.value)} style={{ ...selectStyle, width: 130 }} />
      </Field>
      <Field label="First (minutes)" style={{ marginBottom: 0 }}>
        <input type="number" step="1" min="1" value={rate.baseMinutes} onChange={(e) => set("baseMinutes", e.target.value)} style={{ ...selectStyle, width: 100 }} />
      </Field>
      <Field label="Then, per block ($)" style={{ marginBottom: 0 }}>
        <input type="number" step="0.01" min="0" value={rate.blockRate} onChange={(e) => set("blockRate", e.target.value)} style={{ ...selectStyle, width: 130 }} />
      </Field>
      <Field label="Block size (minutes)" style={{ marginBottom: 0 }}>
        <input type="number" step="1" min="1" value={rate.blockMinutes} onChange={(e) => set("blockMinutes", e.target.value)} style={{ ...selectStyle, width: 100 }} />
      </Field>
    </div>
  );
}

// The org-wide fallback rate — applied to a Response job's "Charged"
// figure in Reports whenever neither its Bureau nor its Monitoring
// company (see NameListEditor's rate override below) has one set.
function ResponseRateEditor({ responseRate, persistResponseRate }) {
  const [draft, setDraft] = useState(responseRate);
  const showToast = useToast();
  useEffect(() => { setDraft(responseRate); }, [responseRate]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(responseRate);

  function save() {
    persistResponseRate(draft);
    showToast("Default response rate saved.");
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 640 }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>Default response rate</div>
      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 10 }}>
        Used for every Response job's "Charged" figure in Reports (Manager only), unless its Bureau or Monitoring
        company below has its own rate set — a Bureau's own rate always wins if both are set.
      </div>
      <RateFields rate={draft} onChange={setDraft} />
      <button onClick={save} disabled={!dirty} style={{ ...primaryBtn, marginTop: 12, opacity: dirty ? 1 : 0.5, cursor: dirty ? "pointer" : "not-allowed" }}>
        Save default rate
      </button>
    </div>
  );
}

function ClientListsManager({
  monitoringCompanies, persistMonitoringCompanies, bureaus, persistBureaus,
  responseRate, persistResponseRate, bureauRates, persistBureauRates, monitoringRates, persistMonitoringRates,
}) {
  return (
    <div>
      <SectionTitle icon={Building2} title="Monitoring & Bureau" />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 20, maxWidth: 720 }}>
        These two lists are what Control Room picks from when adding a new site — searchable as they type, with a
        "New Client" option the moment a name isn't listed yet (which emails a follow-up here so it can be added
        properly). Add names one at a time below, or upload a spreadsheet with a column of names.
      </div>
      <ResponseRateEditor responseRate={responseRate} persistResponseRate={persistResponseRate} />
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        <NameListEditor title="Monitoring companies" singular="Monitoring company" items={monitoringCompanies} persistItems={persistMonitoringCompanies} columnHints={["monitoring"]} rates={monitoringRates} persistRates={persistMonitoringRates} />
        <NameListEditor title="Bureaus" singular="Bureau" items={bureaus} persistItems={persistBureaus} columnHints={["bureau"]} rates={bureauRates} persistRates={persistBureauRates} />
      </div>
    </div>
  );
}

function NameListEditor({ title, singular, items, persistItems, columnHints, rates, persistRates }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const [editingRate, setEditingRate] = useState(null);
  const [rateDraft, setRateDraft] = useState(DEFAULT_RESPONSE_RATE);
  const fileRef = useRef(null);
  const showToast = useToast();
  const showConfirm = useConfirm();

  // Only Bureaus and Monitoring companies pass `rates`/`persistRates` — a
  // per-item rate override for the alarm-response callout charge shown in
  // Manager's Reports tab (see jobCharge in reportUtils.js). A Bureau's
  // own rate wins over a Monitoring company's if a job's site has both.
  function openRateEditor(n) {
    setEditingRate(editingRate === n ? null : n);
    setRateDraft((rates && rates[n]) || DEFAULT_RESPONSE_RATE);
  }

  function saveRate(n) {
    persistRates({ ...rates, [n]: rateDraft });
    setEditingRate(null);
    showToast(`Custom rate saved for ${n}.`);
  }

  function clearRate(n) {
    const updated = { ...rates };
    delete updated[n];
    persistRates(updated);
    setEditingRate(null);
    showToast(`${n} now uses the default rate.`);
  }

  function addName() {
    setError("");
    const trimmed = name.trim();
    if (!trimmed) { setError("Enter a name."); return; }
    if (items.some((i) => i.toLowerCase() === trimmed.toLowerCase())) { setError("That name is already in the list."); return; }
    persistItems("add", { name: trimmed });
    setName("");
    showToast(`${singular} added.`);
  }

  function removeName(n) {
    showConfirm(`Remove "${n}" from ${title.toLowerCase()}?`, () => {
      persistItems("remove", { name: n });
      showToast("Removed.");
    });
  }

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setImportResult(null);
    setError("");
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      if (!rows.length) { setError("That file has no rows to import."); setBusy(false); return; }

      // Same flexible header-matching as SitesImport — falls back to the
      // sheet's first column when nothing matches a hint, so a plain
      // single-column list of names with no header works too.
      const headers = Object.keys(rows[0]);
      const nameHeader = headers.find((h) => columnHints.some((hint) => normalizeHeader(h).includes(hint))) || headers[0];

      const existing = new Set(items.map((i) => i.toLowerCase()));
      const seen = new Set();
      const imported = [];
      rows.forEach((row) => {
        const n = String(row[nameHeader] ?? "").trim();
        if (!n) return;
        const key = n.toLowerCase();
        if (existing.has(key) || seen.has(key)) return;
        seen.add(key);
        imported.push(n);
      });

      if (imported.length) persistItems("addMany", { names: imported });
      setImportResult({ imported: imported.length, total: rows.length });
    } catch (err) {
      setError("Couldn't read that file — make sure it's a valid .xlsx, .xls, or .csv export.");
    }
    setBusy(false);
  }

  return (
    <div style={{ flex: "1 1 320px", minWidth: 280, maxWidth: 400 }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>{title}</div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, maxHeight: 280, overflowY: "auto" }}>
        {items.length === 0 && <Empty text="None added yet." />}
        {items.map((n) => (
          <div key={n}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
              <span style={{ flex: 1 }}>{n}</span>
              {persistRates && (
                <button
                  onClick={() => openRateEditor(n)}
                  title={rates?.[n] ? "Edit this custom rate" : "Set a custom rate for this one"}
                  style={iconBtn}
                >
                  <CreditCard size={12} color={rates?.[n] ? "var(--accent)" : "var(--text-dim)"} />
                </button>
              )}
              <button onClick={() => removeName(n)} title="Remove" style={iconBtn}><Trash2 size={12} color="var(--breach)" /></button>
            </div>
            {editingRate === n && (
              <div style={{ padding: 10, marginTop: 4, marginBottom: 2, borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
                <RateFields rate={rateDraft} onChange={setRateDraft} />
                <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                  <button onClick={() => saveRate(n)} style={primaryBtn}>Save</button>
                  {rates?.[n] && <button onClick={() => clearRate(n)} style={secondaryBtn}>Use default rate</button>}
                  <button onClick={() => setEditingRate(null)} style={secondaryBtn}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") addName(); }}
          placeholder="Add a name…"
          style={{ ...selectStyle, flex: 1 }}
        />
        <button onClick={addName} style={secondaryBtn}>Add</button>
      </div>

      <button onClick={() => fileRef.current?.click()} disabled={busy} style={{ ...secondaryBtn, width: "100%", justifyContent: "center" }}>
        <Upload size={13} /> {busy ? "Importing…" : "Upload spreadsheet"}
      </button>
      <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={handleFile} />

      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}
      {importResult && (
        <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 8 }}>
          Added {importResult.imported} of {importResult.total} row(s) (duplicates and blanks skipped).
        </div>
      )}
    </div>
  );
}

function LogoUploader({ logoUrl, persistLogo, companyName, persistCompanyName }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [nameInput, setNameInput] = useState(companyName || "");
  const showToast = useToast();

  useEffect(() => { setNameInput(companyName || ""); }, [companyName]);

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const dataUrl = await resizeLogo(file);
      await persistLogo(dataUrl);
      showToast("Logo updated.");
    } catch (err) {
      setError("Couldn't read that image — try a different file.");
    }
    setBusy(false);
  }

  function saveName() {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== companyName) { persistCompanyName(trimmed); showToast("Company name saved."); }
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 560 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ width: 48, height: 48, borderRadius: 8, border: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--panel)", flexShrink: 0, overflow: "hidden" }}>
          {logoUrl ? <img src={logoUrl} alt="Current logo" style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : <Radio size={20} color="var(--text-dim)" />}
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Company logo</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>Shown at the top of every screen, for all three sign-in types.</div>
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={busy} style={secondaryBtn}>
          <Upload size={13} /> {busy ? "Uploading…" : logoUrl ? "Replace" : "Upload"}
        </button>
        {logoUrl && <button onClick={() => { persistLogo(""); showToast("Logo removed."); }} title="Remove logo" style={iconBtn}><X size={13} /></button>}
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleFile} />
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}

      <div style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>Company name</div>
          <input
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => { if (e.key === "Enter") { saveName(); e.currentTarget.blur(); } }}
            placeholder="e.g. Ausgroup"
            style={{ width: "100%", boxSizing: "border-box", padding: "7px 10px", borderRadius: 6, border: "1px solid var(--border)", fontSize: 12.5, background: "var(--panel)", color: "var(--text)" }}
          />
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 4 }}>Shown next to the logo as "{nameInput.trim() || companyName} Alarm Response Dispatch".</div>
        </div>
      </div>
    </div>
  );
}

function AccountsManager({ accounts, setAccounts, zones, session, logoUrl, persistLogo, companyName, persistCompanyName }) {
  const [role, setRole] = useState("patrolman");
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [shift, setShift] = useState("");
  const [run, setRun] = useState("Unassigned");
  const [contactNumber, setContactNumber] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Passwords are hashed server-side and never sent back to the client, so
  // the only moment we ever know a plaintext password is right after we
  // set it ourselves (creation or reset) — keyed by "role:loginName" and
  // used by AccountRow's "Send login details" panel.
  const [lastKnownPasswords, setLastKnownPasswords] = useState({});
  const showToast = useToast();

  async function createAccount() {
    setError("");
    const name = loginName.trim();
    if (!name || !password) { setError("Login name and password are required."); return; }
    if (accounts.some((a) => a.loginName.toLowerCase() === name.toLowerCase())) { setError("That login name is already in use — pick a unique one."); return; }
    setBusy(true);
    try {
      const fields = { loginName: name, password, role, displayName: displayName.trim() || name, contactNumber: contactNumber.trim() };
      if (role === "patrolman") { fields.shift = shift.trim(); fields.run = run; }
      const newAccount = await apiCreateAccount(fields);
      setAccounts((prev) => [...prev, newAccount]);
      setLastKnownPasswords((prev) => ({ ...prev, [`${newAccount.role}:${newAccount.loginName}`]: password }));
      showToast(`Login "${name}" created.`);
      setLoginName(""); setPassword(""); setDisplayName(""); setShift(""); setRun("Unassigned"); setContactNumber("");
    } catch (err) {
      setError(err.message || "Couldn't create that login.");
    } finally {
      setBusy(false);
    }
  }

  const groups = [
    { key: "manager", title: "Managers" },
    { key: "operator", title: "Control Room" },
    { key: "patrolman", title: "Patrolmen" },
    { key: "provider", title: "Providers" },
  ];

  return (
    <div>
      <LogoUploader logoUrl={logoUrl} persistLogo={persistLogo} companyName={companyName} persistCompanyName={persistCompanyName} />

      <SectionTitle icon={UserPlus} title="Create a login" />
      <div style={{ maxWidth: 560, marginBottom: 30 }}>
        <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          {["patrolman", "operator", "manager", "provider"].map((r) => (
            <button key={r} onClick={() => setRole(r)} style={{ flex: 1, padding: "8px 0", borderRadius: 7, cursor: "pointer", border: `1px solid ${role === r ? "var(--navy)" : "var(--border)"}`, background: role === r ? "var(--navy)" : "var(--panel)", color: role === r ? "#fff" : "var(--text-dim)", fontWeight: 600, fontSize: 12, textTransform: "capitalize" }}>
              {r === "operator" ? "Control Room" : r}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Login name" style={{ flex: 1 }}>
            <input value={loginName} onChange={(e) => setLoginName(e.target.value)} placeholder={role === "patrolman" ? "e.g. T13" : role === "provider" ? "e.g. AcmeSecurity" : "e.g. ControlRoom3"} style={selectStyle} />
          </Field>
          <Field label="Password" style={{ flex: 1 }}>
            <input value={password} onChange={(e) => setPassword(e.target.value)} style={selectStyle} />
          </Field>
        </div>

        <Field label="Display name (optional)">
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Defaults to the login name" style={selectStyle} />
        </Field>

        {role === "patrolman" && (
          <div style={{ display: "flex", gap: 12 }}>
            <Field label="Shift hours" style={{ flex: 1 }}>
              <input value={shift} onChange={(e) => setShift(e.target.value)} placeholder="e.g. 1800-0600" style={selectStyle} />
            </Field>
            <Field label="Run / zone (for job routing)" style={{ flex: 1 }}>
              <select value={run} onChange={(e) => setRun(e.target.value)} style={selectStyle}>
                <option value="Unassigned">Unassigned</option>
                {zones.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </Field>
          </div>
        )}

        <Field label="Contact number (optional)">
          <input value={contactNumber} onChange={(e) => setContactNumber(e.target.value)} placeholder="e.g. 0412 345 678" style={selectStyle} />
        </Field>

        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}

        <button onClick={createAccount} disabled={busy} style={{ ...primaryBtn, opacity: busy ? 0.6 : 1 }}><UserPlus size={14} /> {busy ? "Creating…" : "Create login"}</button>
      </div>

      <PatrolmanRosterImport accounts={accounts} setAccounts={setAccounts} zones={zones} />

      <SectionTitle icon={Users} title="Existing logins" />
      {groups.map((g) => {
        const list = accounts.filter((a) => a.role === g.key);
        if (!list.length) return null;
        return (
          <div key={g.key} style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>{g.title} ({list.length})</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {list.map((a) => (
                <AccountRow key={a.role + a.loginName} account={a} setAccounts={setAccounts} zones={zones} isSelf={a.loginName === session.loginName && a.role === session.role} lastKnownPassword={lastKnownPasswords[`${a.role}:${a.loginName}`]} onKnowPassword={(pw) => setLastKnownPasswords((prev) => ({ ...prev, [`${a.role}:${a.loginName}`]: pw }))} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AccountRow({ account, setAccounts, zones, isSelf, lastKnownPassword, onKnowPassword }) {
  const [editingPw, setEditingPw] = useState(false);
  const [newPw, setNewPw] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [editingContact, setEditingContact] = useState(false);
  const [newContact, setNewContact] = useState(account.contactNumber || "");
  const [editingLicence, setEditingLicence] = useState(false);
  const [newLicence, setNewLicence] = useState(account.securityLicenceNumber || "");
  const [editingPay, setEditingPay] = useState(false);
  const [bankName, setBankName] = useState(account.bankName || "");
  const [bankAccountName, setBankAccountName] = useState(account.bankAccountName || "");
  const [bsb, setBsb] = useState(account.bsb || "");
  const [bankAccountNumber, setBankAccountNumber] = useState(account.bankAccountNumber || "");
  const [showSendLogin, setShowSendLogin] = useState(false);
  const [showDocs, setShowDocs] = useState(false);
  const [copied, setCopied] = useState(false);
  const showToast = useToast();
  const showConfirm = useConfirm();
  const missingDocs = account.role === "patrolman" || account.role === "provider" ? missingDocumentTypes(account) : [];

  async function update(patch) {
    try {
      const updated = await apiUpdateAccount(account.loginName, account.role, patch);
      setAccounts((prev) => prev.map((a) => (a.loginName === account.loginName && a.role === account.role ? updated : a)));
    } catch (err) {
      showToast(err.message || "Couldn't save that change.", "error");
    }
  }

  function remove() {
    if (isSelf) { showToast("You can't delete the login you're currently signed in with.", "error"); return; }
    showConfirm(`Delete login "${account.loginName}"? This can't be undone.`, async () => {
      try {
        await apiDeleteAccount(account.loginName, account.role);
        setAccounts((prev) => prev.filter((a) => !(a.loginName === account.loginName && a.role === account.role)));
        showToast(`Login "${account.loginName}" removed.`);
      } catch (err) {
        showToast(err.message || "Couldn't delete that login.", "error");
      }
    });
  }

  async function resetPassword() {
    if (newPw.length < 4) return;
    setPwBusy(true);
    try {
      await apiResetPassword(account.loginName, account.role, newPw);
      onKnowPassword(newPw);
      setEditingPw(false);
      setNewPw("");
      showToast("Password reset.");
    } catch (err) {
      showToast(err.message || "Couldn't reset password.", "error");
    } finally {
      setPwBusy(false);
    }
  }

  const inactive = account.active === false;

  const loginMessage = lastKnownPassword
    ? `Your Alarm Response Dispatch login\n\nLogin name: ${account.loginName}\nPassword: ${lastKnownPassword}\n\nSign in at: ${window.location.origin}`
    : `Your Alarm Response Dispatch login\n\nLogin name: ${account.loginName}\n\nSign in at: ${window.location.origin}\n\n(Password not shown — reset it below to set a new one.)`;
  const smsHref = `sms:${encodeURIComponent(account.contactNumber || "")}?body=${encodeURIComponent(loginMessage)}`;

  return (
    <div style={{ padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)", opacity: inactive ? 0.55 : 1 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 140 }}>
          <div style={{ fontSize: 13, fontWeight: 700, fontFamily: "var(--mono)" }}>
            {account.loginName} {isSelf && <span style={{ color: "var(--text-dim)", fontWeight: 400 }}>(you)</span>}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
            {account.displayName}{account.run ? ` · ${account.run}` : ""}{account.shift ? ` · ${account.shift}` : ""}{account.contactNumber ? ` · ${account.contactNumber}` : ""}{account.securityLicenceNumber ? ` · Lic ${account.securityLicenceNumber}` : ""}{inactive ? " · deactivated" : ""}
            {missingDocs.length > 0 && <span style={{ color: "var(--warn)", fontWeight: 600 }}> · Missing: {missingDocs.join(", ")}</span>}
          </div>
        </div>
        {account.role === "patrolman" && (
          <select value={account.run || "Unassigned"} onChange={(e) => update({ run: e.target.value })} style={{ ...selectStyle, width: 150, padding: "6px 8px", fontSize: 11.5 }}>
            <option value="Unassigned">Unassigned</option>
            {zones.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        )}
        <button onClick={() => { setCopied(false); setShowSendLogin((v) => !v); }} title="Send login details" style={iconBtn}><Send size={13} /></button>
        <button onClick={() => { setNewContact(account.contactNumber || ""); setEditingContact((v) => !v); }} title="Edit contact number" style={iconBtn}><Phone size={13} /></button>
        {account.role === "patrolman" && (
          <button onClick={() => { setNewLicence(account.securityLicenceNumber || ""); setEditingLicence((v) => !v); }} title="Edit security licence number" style={iconBtn}><CreditCard size={13} /></button>
        )}
        {account.role === "patrolman" && (
          <button
            onClick={() => {
              setBankName(account.bankName || ""); setBankAccountName(account.bankAccountName || "");
              setBsb(account.bsb || ""); setBankAccountNumber(account.bankAccountNumber || "");
              setEditingPay((v) => !v);
            }}
            title="Edit bank details"
            style={iconBtn}
          >
            <Landmark size={13} />
          </button>
        )}
        {(account.role === "patrolman" || account.role === "provider") && (
          <button onClick={() => setShowDocs((v) => !v)} title="View documents" style={{ ...iconBtn, position: "relative" }}>
            <FileText size={13} color={missingDocs.length > 0 ? "var(--warn)" : undefined} />
          </button>
        )}
        <button onClick={() => { update({ active: inactive ? true : false }); showToast(inactive ? "Login reactivated." : "Login deactivated."); }} title={inactive ? "Reactivate login" : "Deactivate login"} style={iconBtn}>
          <Power size={13} color={inactive ? "var(--ok)" : "var(--text-dim)"} />
        </button>
        <button onClick={() => { setNewPw(""); setShowPw(false); setEditingPw((v) => !v); }} title="Reset password" style={iconBtn}><RotateCcw size={13} /></button>
        <button onClick={remove} title="Delete login" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
      </div>
      {showSendLogin && (
        <div style={{ marginTop: 8, padding: 10, borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
          <pre style={{ whiteSpace: "pre-wrap", fontFamily: "var(--mono)", fontSize: 11, margin: 0, marginBottom: 8 }}>{loginMessage}</pre>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              onClick={() => { navigator.clipboard?.writeText(loginMessage); setCopied(true); }}
              style={secondaryBtn}
            >
              <Copy size={13} /> {copied ? "Copied!" : "Copy message"}
            </button>
            {account.contactNumber ? (
              <a href={smsHref} style={{ ...secondaryBtn, textDecoration: "none" }}>
                <Phone size={13} /> Text via SMS
              </a>
            ) : (
              <span style={{ fontSize: 11.5, color: "var(--text-dim)", alignSelf: "center" }}>Add a contact number to text this directly.</span>
            )}
          </div>
        </div>
      )}
      {editingContact && (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input value={newContact} onChange={(e) => setNewContact(e.target.value)} placeholder="Contact number" style={{ ...selectStyle, fontSize: 12 }} />
          <button
            onClick={() => { update({ contactNumber: newContact.trim() }); setEditingContact(false); showToast("Contact number saved."); }}
            style={secondaryBtn}
          >
            Save
          </button>
        </div>
      )}
      {editingLicence && (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input value={newLicence} onChange={(e) => setNewLicence(e.target.value)} placeholder="Security licence number" style={{ ...selectStyle, fontSize: 12 }} />
          <button
            onClick={() => { update({ securityLicenceNumber: newLicence.trim() }); setEditingLicence(false); showToast("Security licence number saved."); }}
            style={secondaryBtn}
          >
            Save
          </button>
        </div>
      )}
      {editingPay && (
        <div style={{ marginTop: 8, padding: 10, borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
          <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 8 }}>
            Bank details for paying approved shift hours — pay itself is worked out from Pay Rates (day/night/weekend/holiday tiers), not a flat rate here. Alarm-response jobs aren't paid separately.
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 3 }}>Bank name</div>
              <input value={bankName} onChange={(e) => setBankName(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 3 }}>Account name</div>
              <input value={bankAccountName} onChange={(e) => setBankAccountName(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ width: 110 }}>
              <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 3 }}>BSB</div>
              <input value={bsb} onChange={(e) => setBsb(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
            </div>
            <div style={{ width: 150 }}>
              <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 3 }}>Account number</div>
              <input value={bankAccountNumber} onChange={(e) => setBankAccountNumber(e.target.value)} style={{ ...selectStyle, fontSize: 12 }} />
            </div>
          </div>
          <button
            onClick={() => {
              update({ bankName: bankName.trim(), bankAccountName: bankAccountName.trim(), bsb: bsb.trim(), bankAccountNumber: bankAccountNumber.trim() });
              setEditingPay(false);
              showToast("Pay details saved.");
            }}
            style={secondaryBtn}
          >
            Save
          </button>
        </div>
      )}
      {showDocs && (
        <div style={{ marginTop: 8, padding: 10, borderRadius: 7, background: "var(--panel-alt)", border: "1px solid var(--border)" }}>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 8 }}>View-only — {account.displayName} manages these from their own My Profile.</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {REQUIRED_DOCUMENT_TYPES.map((type) => {
              const doc = (account.documents || []).find((d) => d.type === type);
              return (
                <div key={type} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, fontSize: 12 }}>
                  <span>{type}{!doc && <span style={{ color: "var(--warn)" }}> — missing</span>}</span>
                  {doc && <button onClick={() => openOriginalPhoto(doc.path, showToast)} style={{ ...secondaryBtn, fontSize: 11, padding: "4px 8px" }}>View</button>}
                </div>
              );
            })}
            {(account.documents || []).filter((d) => d.type === "Other").map((doc) => (
              <div key={doc.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, fontSize: 12 }}>
                <span>{doc.label || "Other document"}</span>
                <button onClick={() => openOriginalPhoto(doc.path, showToast)} style={{ ...secondaryBtn, fontSize: 11, padding: "4px 8px" }}>View</button>
              </div>
            ))}
          </div>
        </div>
      )}
      {editingPw && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 6 }}>Existing passwords can't be viewed — set a new one and share it now via "Send login details".</div>
          <div style={{ display: "flex", gap: 8 }}>
            <div style={{ position: "relative", flex: 1 }}>
              <input
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                type={showPw ? "text" : "password"}
                placeholder="New password (min 4 chars)"
                style={{ ...selectStyle, fontSize: 12, paddingRight: 30 }}
              />
              <button type="button" onClick={() => setShowPw((v) => !v)} title={showPw ? "Hide password" : "Show password"} style={{ position: "absolute", right: 6, top: 6, background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer" }}>
                {showPw ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <button onClick={resetPassword} disabled={pwBusy || newPw.length < 4} style={{ ...secondaryBtn, opacity: pwBusy || newPw.length < 4 ? 0.6 : 1 }}>
              {pwBusy ? "Saving…" : "Reset"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------
   SITES & RUNS MANAGER
---------------------------------------------------------------- */

function SitesManager({ roster = [], zones, persistZones, sites, persistSites, accounts, setAccounts, session, runSheets, persistRunSheets, zoneAreas, persistZoneAreas, permanentPatrolSites, persistPermanentPatrolSites, runStartPoints, persistRunStartPoints }) {
  return (
    <div>
      <ZonesEditor zones={zones} persistZones={persistZones} sites={sites} persistSites={persistSites} accounts={accounts} setAccounts={setAccounts} />
      <div style={{ height: 30 }} />
      <SitesEditor zones={zones} sites={sites} persistSites={persistSites} />
      {isDanLogin(session) && (
        <>
          <div style={{ height: 30 }} />
          <PatrolOpsManager
            zones={zones} accounts={accounts}
            zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas}
            permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites}
            runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints}
            runSheets={runSheets} persistRunSheets={persistRunSheets} roster={roster}
          />
        </>
      )}
    </div>
  );
}

function ZonesEditor({ zones, persistZones, sites, persistSites, accounts, setAccounts }) {
  const [newZone, setNewZone] = useState("");
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState(null); // zone name currently being renamed
  const [renameValue, setRenameValue] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  function addZone() {
    setError("");
    const name = newZone.trim();
    if (!name) return;
    if (zones.some((z) => z.toLowerCase() === name.toLowerCase())) { setError("That run name already exists."); return; }
    persistZones("add", { name });
    setNewZone("");
    showToast(`Run "${name}" added.`);
  }

  function startRename(z) { setRenaming(z); setRenameValue(z); }

  async function saveRename() {
    const oldName = renaming;
    const newName = renameValue.trim();
    if (!newName || newName === oldName) { setRenaming(null); return; }
    if (zones.some((z) => z.toLowerCase() === newName.toLowerCase() && z !== oldName)) { setError("That run name already exists."); return; }
    const affected = accounts.filter((a) => a.role === "patrolman" && a.run === oldName);
    persistZones("rename", { oldName, newName });
    persistSites("renameRun", { oldName, newName });
    setRenaming(null);
    setError("");
    try {
      if (affected.length) {
        await apiBulkUpdateAccounts({ updates: affected.map((a) => ({ loginName: a.loginName, role: a.role, patch: { run: newName } })) });
        setAccounts((prev) => prev.map((a) => (a.role === "patrolman" && a.run === oldName ? { ...a, run: newName } : a)));
      }
      showToast(`Run renamed to "${newName}".`);
    } catch (err) {
      showToast(err.message || "Run renamed, but patrolman logins may not have updated — refresh to check.", "error");
    }
  }

  function removeZone(z) {
    const siteCount = sites.filter((s) => s.run === z).length;
    const patrolAffected = accounts.filter((a) => a.role === "patrolman" && a.run === z);
    const msg = siteCount || patrolAffected.length
      ? `"${z}" is used by ${siteCount} site(s) and ${patrolAffected.length} patrolman login(s). Delete anyway? They'll be set to Unassigned.`
      : `Delete run "${z}"?`;
    showConfirm(msg, async () => {
      persistZones("remove", { name: z });
      if (siteCount) persistSites("clearRunForZone", { zone: z });
      try {
        if (patrolAffected.length) {
          await apiBulkUpdateAccounts({ updates: patrolAffected.map((a) => ({ loginName: a.loginName, role: a.role, patch: { run: "Unassigned" } })) });
          setAccounts((prev) => prev.map((a) => (a.role === "patrolman" && a.run === z ? { ...a, run: "Unassigned" } : a)));
        }
        showToast(`Run "${z}" removed.`);
      } catch (err) {
        showToast(err.message || "Run removed, but patrolman logins may not have updated — refresh to check.", "error");
      }
    });
  }

  return (
    <div>
      <SectionTitle icon={MapPin} title="Runs / zones" small />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 12 }}>
        Name these however your team already refers to them. Renaming a run updates every site and patrolman assigned to it automatically.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, maxWidth: 420 }}>
        {zones.map((z) => (
          <div key={z} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)" }}>
            {renaming === z ? (
              <>
                <input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} style={{ ...selectStyle, flex: 1, padding: "5px 8px", fontSize: 12.5 }} autoFocus />
                <button onClick={saveRename} style={secondaryBtn}>Save</button>
                <button onClick={() => setRenaming(null)} style={iconBtn}><X size={13} /></button>
              </>
            ) : (
              <>
                <span style={{ flex: 1, fontSize: 13 }}>{z}</span>
                <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  {sites.filter((s) => s.run === z).length} site(s) · {accounts.filter((a) => a.role === "patrolman" && a.run === z).length} patrolman(s)
                </span>
                <button onClick={() => startRename(z)} title="Rename" style={iconBtn}><RotateCcw size={13} /></button>
                <button onClick={() => removeZone(z)} title="Delete" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
              </>
            )}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8, maxWidth: 420 }}>
        <input value={newZone} onChange={(e) => setNewZone(e.target.value)} placeholder="e.g. Bayside Run" style={selectStyle} />
        <button onClick={addZone} style={secondaryBtn}><UserPlus size={13} /> Add run</button>
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}
    </div>
  );
}

/* ---------------------- Sites import (Excel/CSV) ---------------------- */

const SITE_IMPORT_FIELDS = [
  { key: "name", match: (h) => h === "sitename" || h === "name" },
  { key: "address", match: (h) => h === "address" },
  { key: "keyInfo", match: (h) => h.includes("key") || h.includes("swipe") },
  { key: "siteNotes", match: (h) => h.includes("note") },
  { key: "monitoringCo", match: (h) => h.includes("monitoring") },
  { key: "bureau", match: (h) => h === "bureau" },
  { key: "siteContact", match: (h) => h.includes("contact") },
  { key: "poNumber", match: (h) => h === "ponumber" || h === "po" || (h.includes("po") && h.includes("number")) },
  { key: "run", match: (h) => h === "run" || h === "zone" || h.includes("run") || h.includes("zone") },
];

function normalizeHeader(h) {
  return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Reconstructs sites from job history — every dispatched job snapshots its
// site's own fields at the time (see doDispatch), so a site that's gone
// missing from the list but was dispatched to at some point can usually be
// rebuilt from the most recent job that referenced it. Only site notes and
// site contact were never copied onto a job, so those come back blank.
// Read-only until "Add selected" is pressed — nothing here writes anything
// on its own.
function SitesRecovery({ persistSites }) {
  const [checking, setChecking] = useState(false);
  const [candidates, setCandidates] = useState(null); // null = not checked yet
  const [selected, setSelected] = useState(() => new Set());
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const showToast = useToast();

  async function check() {
    setChecking(true);
    setError("");
    try {
      const data = await previewSiteRecovery();
      setCandidates(data.candidates || []);
      setSelected(new Set((data.candidates || []).map((c) => c.id)));
    } catch (err) {
      setError(err.message || "Couldn't check job history.");
    }
    setChecking(false);
  }

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function addSelected() {
    const chosen = candidates.filter((c) => selected.has(c.id)).map(({ lastJobNumber, lastDispatchTime, ...site }) => site);
    if (!chosen.length) return;
    setAdding(true);
    const ok = await persistSites("addMany", { sites: chosen });
    setAdding(false);
    if (ok) {
      showToast(`Added ${chosen.length} site(s) back from job history.`);
      setCandidates((prev) => prev.filter((c) => !selected.has(c.id)));
      setSelected(new Set());
    } else {
      showToast("Couldn't add those sites — try again.", "error");
    }
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Recover missing sites from job history</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
            Every dispatched job keeps a copy of its site's details. If a site has gone missing but was ever dispatched to, it can usually be rebuilt from that — except site notes and site contact, which aren't kept on a job.
          </div>
        </div>
        <button onClick={check} disabled={checking} style={secondaryBtn}>
          <RotateCcw size={13} /> {checking ? "Checking…" : "Check job history"}
        </button>
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {candidates && candidates.length === 0 && !error && (
        <div style={{ color: "var(--text-dim)", fontSize: 12, marginTop: 10 }}>Nothing to recover — every site job history knows about is already in the list.</div>
      )}
      {candidates && candidates.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>
            Found {candidates.length} site(s) referenced by past jobs that aren't in the current list. Review, then add the ones you want back.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "auto", marginBottom: 10 }}>
            {candidates.map((c) => (
              <label key={c.id} style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "6px 10px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12, cursor: "pointer" }}>
                <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} style={{ marginTop: 2 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>{c.name}</div>
                  <div style={{ color: "var(--text-dim)", fontSize: 11 }}>{c.address}</div>
                  <div style={{ color: "var(--text-dim)", fontSize: 10.5, marginTop: 2 }}>
                    Run: {c.run}{c.monitoringCo ? ` · Monitoring: ${c.monitoringCo}` : ""}{c.bureau ? ` · Bureau: ${c.bureau}` : ""} · last seen on {c.lastJobNumber || "a job"}
                  </div>
                </div>
              </label>
            ))}
          </div>
          <button onClick={addSelected} disabled={adding || selected.size === 0} style={primaryBtn}>
            {adding ? "Adding…" : `Add ${selected.size} selected site(s)`}
          </button>
        </div>
      )}
    </div>
  );
}

function SitesImport({ zones, sites, persistSites }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      if (!rows.length) { setError("That file has no rows to import."); setBusy(false); return; }

      const headers = Object.keys(rows[0]);
      const fieldToHeader = {};
      SITE_IMPORT_FIELDS.forEach(({ key, match }) => {
        const h = headers.find((h) => match(normalizeHeader(h)));
        if (h) fieldToHeader[key] = h;
      });

      const existingKeys = new Set(sites.map((s) => `${(s.name || "").trim().toLowerCase()}|${(s.address || "").trim().toLowerCase()}`));
      const seen = new Set();
      let skippedMissing = 0;
      let skippedDupe = 0;
      const imported = [];

      rows.forEach((row, i) => {
        const get = (key) => (fieldToHeader[key] ? String(row[fieldToHeader[key]] ?? "").trim() : "");
        const name = get("name");
        const address = get("address");
        if (!name || !address) { skippedMissing++; return; }
        const dedupeKey = `${name.toLowerCase()}|${address.toLowerCase()}`;
        if (existingKeys.has(dedupeKey) || seen.has(dedupeKey)) { skippedDupe++; return; }
        seen.add(dedupeKey);
        imported.push({
          id: `site_import_${Date.now()}_${i}`,
          name,
          address,
          run: get("run") || zones[0] || "Unassigned",
          monitoringCo: get("monitoringCo"),
          bureau: get("bureau"),
          poNumber: get("poNumber"),
          keyInfo: get("keyInfo"),
          siteNotes: get("siteNotes"),
          siteContact: get("siteContact"),
          alarmCode: "",
        });
      });

      if (imported.length) persistSites("addMany", { sites: imported });
      setResult({ imported: imported.length, skippedMissing, skippedDupe, total: rows.length });
    } catch (err) {
      setError("Couldn't read that file — make sure it's a valid .xlsx, .xls, or .csv export.");
    }
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 560 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Import sites from Excel</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
            Columns recognized: Site name, Address, Key/swipe card, Site notes, Monitoring, Bureau, Site contact (PO number and Run/zone also picked up if present). Site name and Address are required per row.
          </div>
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={busy} style={secondaryBtn}>
          <Upload size={13} /> {busy ? "Importing…" : "Choose file"}
        </button>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={handleFile} />
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {result && (
        <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 10 }}>
          Imported {result.imported} of {result.total} row(s).
          {result.skippedDupe > 0 && ` ${result.skippedDupe} skipped as duplicates of existing sites.`}
          {result.skippedMissing > 0 && ` ${result.skippedMissing} skipped (missing site name or address).`}
        </div>
      )}
    </div>
  );
}

function SitesEditor({ zones, sites, persistSites }) {
  const blank = { name: "", address: "", run: zones[0] || "Unassigned", monitoringCo: "", monitoringEmail: "", bureau: "", poNumber: "", keyInfo: "", siteNotes: "", siteContact: "", alarmCode: "" };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const showToast = useToast();
  const showConfirm = useConfirm();

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  // Column headers match what SitesImport above recognizes (see
  // SITE_IMPORT_FIELDS/normalizeHeader) — "Monitoring" is kept ahead of
  // "Monitoring email" in sheet order so a round-tripped file (download,
  // edit offline, re-upload) can't have the email column mistaken for the
  // monitoring company by that header's loose `includes("monitoring")`
  // match. Always the full list, ignoring the on-screen search filter, so
  // there's never a question of whether this was a partial export.
  async function downloadSitesExcel() {
    if (!sites.length) return;
    setExportBusy(true);
    try {
      const XLSX = await import("xlsx");
      const rows = sites.map((s) => ({
        "Site name": s.name || "",
        "Address": s.address || "",
        "Run / Zone": s.run || "",
        "Monitoring": s.monitoringCo || "",
        "Monitoring email": s.monitoringEmail || "",
        "Bureau": s.bureau || "",
        "PO number": s.poNumber || "",
        "Key / swipe card": s.keyInfo || "",
        "Alarm code": s.alarmCode || "",
        "Site contact": s.siteContact || "",
        "Site notes": s.siteNotes || "",
      }));
      const sheet = XLSX.utils.json_to_sheet(rows);
      sheet["!cols"] = [
        { wch: 28 }, { wch: 36 }, { wch: 12 }, { wch: 20 }, { wch: 26 },
        { wch: 20 }, { wch: 14 }, { wch: 20 }, { wch: 12 }, { wch: 20 }, { wch: 30 },
      ];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, "Sites");
      XLSX.writeFile(workbook, `sites-${todayDDMMYY()}.xlsx`);
    } catch (e) {
      showToast("Couldn't generate the file — try again.", "error");
    }
    setExportBusy(false);
  }

  function startEdit(site) { setEditingId(site.id); setForm({ ...blank, ...site }); }
  function cancelEdit() { setEditingId(null); setForm(blank); setError(""); }

  function save() {
    setError("");
    if (!form.name.trim() || !form.address.trim()) { setError("Site name and address are required."); return; }
    if (editingId) {
      persistSites("update", { id: editingId, site: form });
      showToast("Site changes saved.");
    } else {
      persistSites("add", { site: { ...form, id: `site_${Date.now()}` } });
      showToast(`Site "${form.name.trim()}" added.`);
    }
    cancelEdit();
  }

  function remove(id) {
    showConfirm("Delete this site? Past jobs already dispatched to it keep their own record.", () => {
      persistSites("remove", { id });
      if (editingId === id) cancelEdit();
      showToast("Site removed.");
    });
  }

  function clearAll() {
    showConfirm(
      `Delete all ${sites.length} site(s)? This can't be undone — past jobs already dispatched keep their own record, but the site list will be empty.`,
      () => {
        persistSites("clearAll", {});
        cancelEdit();
        showToast("All sites removed.");
      },
      { confirmLabel: "Delete all" }
    );
  }

  const q = filter.trim().toLowerCase();
  const filteredSites = q
    ? sites.filter((s) => [s.name, s.address, s.monitoringCo, s.bureau, s.poNumber].some((v) => (v || "").toLowerCase().includes(q)))
    : sites;

  return (
    <div>
      <SectionTitle icon={Building2} title={editingId ? "Edit site" : "Add a site"} small />
      <div style={{ maxWidth: 560, marginBottom: 24 }}>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Site name" style={{ flex: 1 }}><input value={form.name} onChange={(e) => set("name", e.target.value)} style={selectStyle} /></Field>
          <Field label="Run / zone" style={{ width: 170 }}>
            <select value={form.run} onChange={(e) => set("run", e.target.value)} style={selectStyle}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </Field>
        </div>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Address" style={{ flex: 1 }}><input value={form.address} onChange={(e) => set("address", e.target.value)} placeholder="Street, suburb, state" style={selectStyle} /></Field>
          <Field label="PO number" style={{ width: 150 }}><input value={form.poNumber} onChange={(e) => set("poNumber", e.target.value)} style={selectStyle} /></Field>
        </div>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Monitoring" style={{ flex: 1 }}><input value={form.monitoringCo} onChange={(e) => set("monitoringCo", e.target.value)} placeholder="Who dispatches the alarm to us" style={selectStyle} /></Field>
          <Field label="Bureau" style={{ flex: 1 }}><input value={form.bureau} onChange={(e) => set("bureau", e.target.value)} placeholder="Who we invoice, if different" style={selectStyle} /></Field>
        </div>
        <Field label="Monitoring email (optional)"><input type="email" value={form.monitoringEmail} onChange={(e) => set("monitoringEmail", e.target.value)} placeholder="Where to send the outcome report" style={selectStyle} /></Field>
        <Field label="Site contact (optional)"><input value={form.siteContact} onChange={(e) => set("siteContact", e.target.value)} style={selectStyle} /></Field>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Key / swipe card (optional)" style={{ flex: 1 }}><input value={form.keyInfo} onChange={(e) => set("keyInfo", e.target.value)} style={selectStyle} /></Field>
          <Field label="Alarm code" style={{ width: 130 }}><input value={form.alarmCode} onChange={(e) => set("alarmCode", e.target.value)} style={selectStyle} /></Field>
        </div>
        <Field label="Site notes (optional)"><textarea rows={2} value={form.siteNotes} onChange={(e) => set("siteNotes", e.target.value)} style={{ ...selectStyle, resize: "vertical" }} /></Field>
        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={save} style={primaryBtn}><UserPlus size={14} /> {editingId ? "Save changes" : "Add site"}</button>
          {editingId && <button onClick={cancelEdit} style={secondaryBtn}>Cancel</button>}
        </div>
      </div>

      <SitesRecovery persistSites={persistSites} />

      <SitesImport zones={zones} sites={sites} persistSites={persistSites} />

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <SectionTitle icon={MapPin} title={`Sites (${sites.length})`} small />
        <div style={{ display: "flex", gap: 8 }}>
          {sites.length > 0 && (
            <button onClick={downloadSitesExcel} disabled={exportBusy} style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px", opacity: exportBusy ? 0.6 : 1 }}>
              <Download size={13} /> {exportBusy ? "Preparing…" : "Download sites (Excel)"}
            </button>
          )}
          {sites.length > 0 && (
            <button onClick={clearAll} style={{ ...iconBtn, width: "auto", padding: "6px 10px", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--breach)" }}>
              <Trash2 size={13} /> Clear all sites
            </button>
          )}
        </div>
      </div>
      <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search by name, address, monitoring, bureau, PO number…" style={{ ...selectStyle, marginBottom: 10 }} />
      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 480, overflowY: "auto" }}>
        {filteredSites.map((s) => (
          <div key={s.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                {s.address} · {s.run}{s.monitoringCo ? ` · Mon: ${s.monitoringCo}` : ""}{s.bureau ? ` · Bureau: ${s.bureau}` : ""}{s.poNumber ? ` · PO ${s.poNumber}` : ""}
              </div>
            </div>
            <button onClick={() => startEdit(s)} title="Edit" style={iconBtn}><RotateCcw size={13} /></button>
            <button onClick={() => remove(s.id)} title="Delete" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
          </div>
        ))}
        {sites.length === 0 && <Empty text="No sites yet — add your first one above, or import from Excel." />}
        {sites.length > 0 && filteredSites.length === 0 && <Empty text="No sites match that search." />}
      </div>
    </div>
  );
}

function makeRunSheetId() {
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Patrol Ops — private pilot, rendered only for isDanLogin (see
// SitesManager). Three pieces: Regions (a Google-Maps-drawn area laid
// over an existing run/zone name), Patrol Sites (a geofence point + a
// weekly patrol schedule added to an existing site), and Run Sheets (a
// named, ordered group of sites for one patrol, optionally bulk-loaded
// from a region). No clock-in gate or patrolman-side execution yet —
// this is Control Room grouping/scheduling only.
function PatrolOpsManager({ zones, accounts, zoneAreas, persistZoneAreas, permanentPatrolSites, persistPermanentPatrolSites, runStartPoints, persistRunStartPoints, runSheets, persistRunSheets, roster = [] }) {
  const [subTab, setSubTab] = useState("regions");
  const tabs = [["regions", "Regions"], ["sites", "Permanent Patrol Sites"], ["runs", "Run Sheets"]];

  return (
    <div>
      <div style={{ padding: 12, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 20, maxWidth: 760, fontSize: 12, color: "var(--text-dim)" }}>
        <b style={{ color: "var(--text)" }}>Patrol Ops (pilot — visible only to this login).</b> Regions map an area onto an existing run/zone above. Permanent Patrol Sites are the sites you visit on a recurring basis — separate from the alarm-response Sites section above. Run Sheets pull a region's permanent patrol sites together for one patrol. Nothing here affects dispatch yet.
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
        {tabs.map(([key, label]) => (
          <button
            key={key}
            onClick={() => setSubTab(key)}
            style={{ ...secondaryBtn, background: subTab === key ? "var(--navy)" : "var(--panel)", color: subTab === key ? "#fff" : "var(--text)", borderColor: subTab === key ? "var(--navy)" : "var(--border)" }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab === "regions" && <RegionsManager zones={zones} zoneAreas={zoneAreas} persistZoneAreas={persistZoneAreas} permanentPatrolSites={permanentPatrolSites} runStartPoints={runStartPoints} persistRunStartPoints={persistRunStartPoints} />}
      {subTab === "sites" && <PermanentPatrolSitesEditor zones={zones} zoneAreas={zoneAreas} permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites} />}
      {subTab === "runs" && (
        <RunSheetsManager zones={zones} accounts={accounts} zoneAreas={zoneAreas} permanentPatrolSites={permanentPatrolSites} runSheets={runSheets} persistRunSheets={persistRunSheets} roster={roster} />
      )}
    </div>
  );
}

// Maps an area onto an existing run/zone name from the Runs/zones section
// above — not a separate region list of its own, so this stays the one
// "run" concept the rest of the app already has, just with a real mapped
// area layered on for the ones that get patrolled.
// Master-detail: pick a region on the left (narrow — it's just a name and
// a one-line status), and the right side — the biggest space on the
// screen — shows its map editor plus every Permanent Patrol Site already
// assigned to it, instead of an accordion that pushes everything else
// down the page.
function RegionsManager({ zones, zoneAreas, persistZoneAreas, permanentPatrolSites, runStartPoints, persistRunStartPoints }) {
  const [selected, setSelected] = useState(zones[0] || null);
  const areaByZone = useMemo(() => new Map(zoneAreas.map((z) => [z.zoneName, z])), [zoneAreas]);
  const area = selected ? areaByZone.get(selected) : null;
  const startPoint = selected ? runStartPoints.find((p) => p.zoneName === selected) : null;
  const sitesInRegion = selected ? permanentPatrolSites.filter((s) => s.region === selected) : [];

  return (
    <div>
      <SectionTitle icon={MapPin} title="Regions — mapped areas for your runs/zones" small />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 12, maxWidth: 760 }}>
        These are the same runs/zones from the section above. Draw an area for one here so Run Sheets can pull in every site that belongs to it.
      </div>
      {zones.length === 0 ? (
        <Empty text="No runs/zones yet — add one in the Runs / zones section above." />
      ) : (
        <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
          <div style={{ width: 230, flexShrink: 0, display: "flex", flexDirection: "column", gap: 4, border: "1px solid var(--border)", borderRadius: 10, padding: 6, maxHeight: 600, overflowY: "auto" }}>
            {zones.map((z) => {
              const a = areaByZone.get(z);
              const isSel = selected === z;
              return (
                <button
                  key={z}
                  onClick={() => setSelected(z)}
                  style={{
                    display: "block", textAlign: "left", border: "none", borderRadius: 7, padding: "9px 10px", cursor: "pointer",
                    background: isSel ? "var(--navy)" : "transparent", color: isSel ? "#fff" : "var(--text)",
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{z}</div>
                  <div style={{ fontSize: 11, color: isSel ? "#B9C4D6" : "var(--text-dim)" }}>
                    {a?.path?.length ? `Area mapped — ${a.path.length}-point shape` : "No area mapped yet"}
                  </div>
                </button>
              );
            })}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            {selected ? (
              <>
                {/* Keyed by region: the map is built once per editor, so each region gets its own fresh map with its own saved shape. */}
                <RegionAreaEditor key={selected} zoneName={selected} zoneArea={area} persistZoneAreas={persistZoneAreas} />
                <RunStartPointEditor key={`${selected}-start`} zoneName={selected} startPoint={startPoint} persistRunStartPoints={persistRunStartPoints} />
                <div style={{ marginTop: 22 }}>
                  <SectionTitle icon={MapPin} title={`Sites in "${selected}"`} small />
                  {sitesInRegion.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No Permanent Patrol Sites assigned to this region yet.</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {sitesInRegion.map((s) => (
                        <div key={s.id} style={{ padding: "9px 12px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--panel)" }}>
                          <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name}</div>
                          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{s.customer ? `${s.customer} · ` : ""}{s.address}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <Empty text="Select a region on the left." />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// One shared geofenced start/finish point per run/zone — reuses
// SiteGeofenceEditor exactly as PermanentPatrolSitesEditor does, just
// upserted by zoneName (see applyRunStartPointsOpLocal) instead of a
// site id. Read directly by api/patrol-runs.js to gate a patrolman
// starting/finishing today's Run Sheet for this run.
function RunStartPointEditor({ zoneName, startPoint, persistRunStartPoints }) {
  const [panel, setPanel] = useState(false);
  const [address, setAddress] = useState(startPoint?.address || "");
  // SiteGeofenceEditor only geocodes initialAddress once, at the moment
  // it mounts — it was mounting the instant the panel opened (address
  // still blank for a brand-new point), so the map sat at the default
  // Sydney center no matter what got typed afterward. mapKey delays
  // mounting it until "Find on map" is pressed, using whatever's in the
  // address field right then, and remounts fresh (re-geocoding) each
  // time it's pressed again after an edit.
  const [mapKey, setMapKey] = useState(startPoint?.geofence ? 1 : 0);
  const showToast = useToast();
  const showConfirm = useConfirm();

  async function apply(geofence) {
    const ok = await persistRunStartPoints("set", { point: { zoneName, address: address.trim(), geofence } });
    if (ok) { showToast("Start/finish point saved."); setPanel(false); }
    else showToast("Couldn't save — try again.", "error");
  }

  function remove() {
    showConfirm(`Remove the start/finish point for "${zoneName}"? Patrolmen won't be able to start or finish this run's sheet until a new one is set.`, async () => {
      const ok = await persistRunStartPoints("remove", { zoneName });
      if (ok) showToast("Start/finish point removed.");
    });
  }

  return (
    <div style={{ marginTop: 22 }}>
      <SectionTitle icon={Pin} title={`Start / finish point for "${zoneName}"`} small />
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 10, maxWidth: 700 }}>
        Patrolmen on this run have to be here, geofenced, to start and to finish today's Run Sheet — one shared spot for everyone on "{zoneName}".
      </div>
      {startPoint?.geofence && !panel ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
          <div style={{ fontSize: 12.5 }}>{startPoint.address || "Location set"} · {startPoint.geofence.radiusMeters}m geofence</div>
          <button onClick={() => { setAddress(startPoint.address || ""); setMapKey(1); setPanel(true); }} style={secondaryBtn}>Edit</button>
          <button onClick={remove} style={{ ...secondaryBtn, color: "var(--breach)", borderColor: "var(--breach)66" }}>Remove</button>
        </div>
      ) : !panel ? (
        <button onClick={() => { setMapKey(0); setPanel(true); }} style={{ ...secondaryBtn, marginBottom: 10 }}>+ Set start/finish point</button>
      ) : null}
      {panel && (
        <div style={{ maxWidth: 560 }}>
          <Field label="Address">
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); setMapKey((k) => k + 1); } }}
              placeholder="Street, suburb, state — then press Find on map"
              style={selectStyle}
            />
          </Field>
          <button onClick={() => setMapKey((k) => k + 1)} disabled={!address.trim()} style={{ ...secondaryBtn, marginBottom: 10, opacity: address.trim() ? 1 : 0.5 }}>
            Find on map
          </button>
          {mapKey > 0 && (
            <SiteGeofenceEditor key={mapKey} initialGeofence={startPoint?.geofence} initialAddress={address} zoneAreas={[]} onApply={(geofence) => apply(geofence)} />
          )}
          <button onClick={() => setPanel(false)} style={{ ...secondaryBtn, marginTop: 8 }}>Cancel</button>
        </div>
      )}
    </div>
  );
}

// A freehand polygon on a Google Map standing in for a region's area —
// drawn by clicking each corner directly, not via the Maps Drawing
// library's DrawingManager, which Google removed from the Maps
// JavaScript API as of v3.65 (a plain circle was this editor's first
// cut; a hand-rolled click-to-place-point flow was its second, after
// DrawingManager stopped working). Mounted only while its region is
// expanded (see RegionsManager), so it only ever loads the Maps script
// when one is actually opened.
function RegionAreaEditor({ zoneName, zoneArea, persistZoneAreas }) {
  const mapRef = useRef(null);
  const mapObjRef = useRef(null);
  const polygonRef = useRef(null);
  const drawPathRef = useRef([]);
  const clickListenerRef = useRef(null);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [hasShape, setHasShape] = useState(!!zoneArea?.path?.length);
  const [drawing, setDrawing] = useState(false);
  const [pointCount, setPointCount] = useState(0);
  const showToast = useToast();

  useEffect(() => {
    let cancelled = false;
    loadGoogleMaps().then((maps) => {
      if (cancelled || !mapRef.current) return;
      const center = zoneArea?.path?.[0] || DEFAULT_MAP_CENTER;
      const map = new maps.Map(mapRef.current, { center, zoom: zoneArea?.path?.length ? 12 : 10, streetViewControl: false, mapTypeControl: false, fullscreenControl: true });
      mapObjRef.current = map;

      if (zoneArea?.path?.length) {
        const polygon = new maps.Polygon({
          map, paths: zoneArea.path, editable: true, draggable: true,
          fillOpacity: 0.12, strokeColor: "#0B2545", fillColor: "#0B2545",
        });
        polygonRef.current = polygon;
        const bounds = new maps.LatLngBounds();
        zoneArea.path.forEach((p) => bounds.extend(p));
        map.fitBounds(bounds);
      }
      setReady(true);
    }).catch((e) => setError(e.message));
    return () => {
      cancelled = true;
      if (clickListenerRef.current) clickListenerRef.current.remove();
    };
  }, []);

  function startDrawing() {
    const map = mapObjRef.current;
    const maps = window.google?.maps;
    if (!map || !maps) return;
    if (polygonRef.current) { polygonRef.current.setMap(null); polygonRef.current = null; }
    drawPathRef.current = [];
    setPointCount(0);
    setHasShape(false);
    setDrawing(true);

    if (clickListenerRef.current) clickListenerRef.current.remove();
    clickListenerRef.current = map.addListener("click", (e) => {
      drawPathRef.current = [...drawPathRef.current, e.latLng];
      setPointCount(drawPathRef.current.length);
      if (!polygonRef.current) {
        polygonRef.current = new maps.Polygon({
          map, paths: drawPathRef.current, editable: false, draggable: false,
          fillOpacity: 0.12, strokeColor: "#0B2545", fillColor: "#0B2545",
        });
      } else {
        polygonRef.current.setPath(drawPathRef.current);
      }
    });
  }

  function finishDrawing() {
    if (drawPathRef.current.length < 3) { showToast("Click at least 3 points before finishing.", "error"); return; }
    if (clickListenerRef.current) { clickListenerRef.current.remove(); clickListenerRef.current = null; }
    if (polygonRef.current) { polygonRef.current.setEditable(true); polygonRef.current.setDraggable(true); }
    setDrawing(false);
    setHasShape(true);
  }

  function clearShape() {
    if (clickListenerRef.current) { clickListenerRef.current.remove(); clickListenerRef.current = null; }
    if (polygonRef.current) { polygonRef.current.setMap(null); polygonRef.current = null; }
    drawPathRef.current = [];
    setPointCount(0);
    setDrawing(false);
    setHasShape(false);
  }

  function save() {
    const p = polygonRef.current;
    if (!p) return;
    const path = p.getPath().getArray().map((ll) => ({ lat: ll.lat(), lng: ll.lng() }));
    if (path.length < 3) { showToast("Draw a shape with at least 3 points first.", "error"); return; }
    persistZoneAreas("set", { zoneArea: { zoneName, path } });
    showToast(`Area saved for "${zoneName}".`);
  }

  if (error) {
    return <div style={{ fontSize: 12, color: "var(--breach)" }}>Couldn't load the map — {error}. Add VITE_GOOGLE_MAPS_API_KEY in Vercel's environment variables and redeploy.</div>;
  }

  return (
    <div>
      <div ref={mapRef} style={{ width: "100%", height: 320, borderRadius: 8, border: "1px solid var(--border)", marginBottom: 8 }} />
      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>
        {drawing
          ? `Click each corner of the area on the map (${pointCount} placed so far), then "Finish shape".`
          : hasShape
          ? "Drag a corner to adjust its shape, or drag an edge to add a point. \"Clear & redraw\" starts over."
          : "Click \"Draw area\", then click each corner of the shape on the map."}
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        {!drawing && !hasShape && <button onClick={startDrawing} disabled={!ready} style={{ ...primaryBtn, opacity: ready ? 1 : 0.6 }}>Draw area</button>}
        {drawing && <button onClick={finishDrawing} style={primaryBtn}>Finish shape</button>}
        {hasShape && !drawing && <button onClick={save} style={primaryBtn}>Save area for "{zoneName}"</button>}
        {(hasShape || drawing) && <button onClick={clearShape} style={secondaryBtn}>Clear &amp; redraw</button>}
      </div>
    </div>
  );
}

function makePermanentPatrolSiteId() {
  return `pps_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Which drawn region (if any) a point falls inside — same containsLocation
// check SiteGeofenceEditor and the Excel import already each do on their
// own; shared here so the Site Name place search can suggest a region too
// the moment an address is picked, without duplicating the geometry math
// a third time.
function suggestRegionForPoint(maps, zoneAreas, point) {
  if (!maps?.geometry || !point) return "";
  const latLng = new maps.LatLng(point.lat, point.lng);
  for (const za of zoneAreas) {
    if (!za.path?.length) continue;
    const polygon = new maps.Polygon({ paths: za.path });
    if (maps.geometry.poly.containsLocation(latLng, polygon)) return za.zoneName;
  }
  return "";
}

// A draggable pin + resizable circle for one Permanent Patrol Site's
// geofence. Purely local — commits nothing on its own; the parent
// (PermanentPatrolSitesEditor) takes the result via onApply and saves it
// together with the rest of that site's own form. Pre-seeds the pin from
// the typed address via forward geocoding when no geofence is set yet,
// and suggests whichever region's drawn area (see RegionAreaEditor)
// contains the pin — a suggestion only; the Region field stays a plain,
// freely-editable dropdown the way the user asked for ("it should
// suggest... but we should have flexibility to change wherever we want").
function SiteGeofenceEditor({ initialGeofence, initialAddress, zoneAreas, onApply }) {
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const circleRef = useRef(null);
  const [error, setError] = useState("");
  const [radius, setRadius] = useState(initialGeofence?.radiusMeters || 100);
  const [ready, setReady] = useState(false);
  const [suggestedRegion, setSuggestedRegion] = useState(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let maps;
      try {
        maps = await loadGoogleMaps();
      } catch (e) {
        if (!cancelled) setError(e.message);
        return;
      }
      if (cancelled || !mapRef.current) return;

      let center = initialGeofence?.center;
      if (!center && initialAddress?.trim()) {
        const geo = await forwardGeocode(initialAddress).catch(() => null);
        if (geo) center = { lat: geo.lat, lng: geo.lon };
      }
      center = center || DEFAULT_MAP_CENTER;

      const map = new maps.Map(mapRef.current, { center, zoom: initialGeofence ? 16 : 14, streetViewControl: false, mapTypeControl: false, fullscreenControl: true });
      const marker = new maps.Marker({ map, position: center, draggable: true });
      const circle = new maps.Circle({
        map, center, radius: initialGeofence?.radiusMeters || 100,
        editable: true, fillOpacity: 0.15, strokeColor: "#B45309", fillColor: "#B45309",
      });

      // Wrapped defensively: a malformed region path here (e.g. from an
      // old/degenerate drawing) used to throw uncaught and abort this
      // whole setup before setReady(true) ever ran — leaving "Use this
      // location" permanently disabled even though the map, pin and
      // circle all rendered fine. A bad region suggestion should never
      // be able to block actually using the map.
      function suggestRegionFor(pos) {
        try {
          const point = new maps.LatLng(pos.lat(), pos.lng());
          for (const za of zoneAreas) {
            if (!za.path?.length) continue;
            const polygon = new maps.Polygon({ paths: za.path });
            if (maps.geometry.poly.containsLocation(point, polygon)) { setSuggestedRegion(za.zoneName); return; }
          }
          setSuggestedRegion(null);
        } catch (e) {
          console.error("Region suggestion failed — leaving it unsuggested.", e);
          setSuggestedRegion(null);
        }
      }

      marker.addListener("drag", () => circle.setCenter(marker.getPosition()));
      marker.addListener("dragend", () => suggestRegionFor(marker.getPosition()));
      circle.addListener("center_changed", () => marker.setPosition(circle.getCenter()));
      circle.addListener("radius_changed", () => setRadius(Math.round(circle.getRadius())));
      markerRef.current = marker;
      circleRef.current = circle;
      setReady(true);
      suggestRegionFor(center);
    })();
    return () => { cancelled = true; };
  }, []);

  function apply() {
    const m = markerRef.current;
    const c = circleRef.current;
    if (!m || !c) return;
    const pos = m.getPosition();
    onApply({ center: { lat: pos.lat(), lng: pos.lng() }, radiusMeters: Math.round(c.getRadius()) }, suggestedRegion);
  }

  function setRadiusValue(v) {
    const n = Math.max(10, Math.min(2000, Math.round(Number(v) || 0) || 100));
    setRadius(n);
    if (circleRef.current) circleRef.current.setRadius(n);
  }

  if (error) {
    return <div style={{ fontSize: 12, color: "var(--breach)" }}>Couldn't load the map — {error}. Add VITE_GOOGLE_MAPS_API_KEY in Vercel's environment variables and redeploy.</div>;
  }

  return (
    <div>
      <div ref={mapRef} style={{ width: "100%", height: 260, borderRadius: 8, border: "1px solid var(--border)", marginBottom: 8 }} />
      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 8 }}>Drag the pin to the site's door, drag the circle's edge to resize the geofence, or type an exact radius:</div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <input
          type="number" min={10} max={2000} step={10}
          value={radius}
          onChange={(e) => setRadiusValue(e.target.value)}
          style={{ ...selectStyle, width: 90 }}
        />
        <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>metres</span>
      </div>
      {suggestedRegion && (
        <div style={{ fontSize: 11.5, color: "var(--navy)", marginBottom: 8 }}>
          📍 Falls inside "{suggestedRegion}"'s mapped area — change the Region field above if you'd rather keep it in a different one.
        </div>
      )}
      <button onClick={apply} disabled={!ready} style={{ ...primaryBtn, opacity: ready ? 1 : 0.6 }}>Use this location</button>
    </div>
  );
}

const PATROL_WEEKDAYS = [
  { key: "mon", label: "Mon" }, { key: "tue", label: "Tue" }, { key: "wed", label: "Wed" },
  { key: "thu", label: "Thu" }, { key: "fri", label: "Fri" }, { key: "sat", label: "Sat" }, { key: "sun", label: "Sun" },
];
// A day's schedule is a list of visits rather than one shared count/window,
// so a single day can mix types and so several specific-time patrols each
// get their own time instead of sharing one window.
// type is "patrol" | "lockup" | "unlock" | "escort" | "withdrawal":
//   - patrol, mode "anytime": count patrols sometime within start–end
//     (both left blank = no window at all, fully unconstrained)
//   - patrol, mode "specific": one patrol at the exact time in `time`
//   - lockup / unlock / escort / withdrawal, mode "specific": one exact
//     time in `time`
//   - lockup / unlock / escort / withdrawal, mode "window": sometime
//     within start–end, exact moment left flexible — same idea as a
//     patrol's "any time" window, just without a headcount
const VISIT_TYPES = [
  { value: "patrol", label: "Patrol" },
  { value: "lockup", label: "Lock-up" },
  { value: "unlock", label: "Unlock" },
  { value: "escort", label: "Staff Escort" },
  { value: "withdrawal", label: "Withdrawal" },
];
const BLANK_VISIT = { type: "patrol", mode: "anytime", count: 1, start: "", end: "", time: "", durationMinutes: "" };
const BLANK_DAY_SCHEDULE = { enabled: false, visits: [{ ...BLANK_VISIT }] };

// durationMinutes (expected time on site) is stored but not consumed
// anywhere yet — same as a site's keyCode field — ready for a future run
// sheet/reporting feature to read, not wired up to one yet.
function visitSummaryText(v) {
  const typeLabel = VISIT_TYPES.find((t) => t.value === v.type)?.label || v.type;
  const duration = Number(v.durationMinutes) > 0 ? ` · ~${v.durationMinutes} min onsite` : "";
  if (v.type !== "patrol") {
    return (v.mode === "window" ? `${typeLabel} (${v.start || "?"}–${v.end || "?"})` : `${typeLabel} ${v.time || "?"}`) + duration;
  }
  if (v.mode === "specific") return `Patrol ${v.time || "?"}${duration}`;
  const count = v.count || 1;
  return (v.start && v.end ? `${count} patrol${count > 1 ? "s" : ""} (${v.start}–${v.end})` : `${count} patrol${count > 1 ? "s" : ""}, any time`) + duration;
}

// One line standing in for a site's whole weekly schedule — shows the
// days it's active and the first active day's first visit as a
// representative sample; the editor itself (PatrolScheduleEditor) is
// where every day's own visits actually show.
function scheduleSummaryText(record) {
  if (!record?.schedule) return "No schedule set";
  const active = PATROL_WEEKDAYS.filter(({ key }) => record.schedule[key]?.enabled);
  if (!active.length) return "No days scheduled";
  const days = active.map((d) => d.label).join(",");
  const visits = record.schedule[active[0].key]?.visits || [];
  const sample = visits.length ? visitSummaryText(visits[0]) : "no visits set";
  return `${days} · ${sample}${visits.length > 1 ? ` +${visits.length - 1} more` : ""}`;
}

// The whole weekly schedule at a glance in the site details (no click
// needed): one line per active day with every visit. No schedule, or no
// days ticked, shows a prompt to update it.
function ScheduleOverview({ schedule, onEdit }) {
  const active = schedule ? PATROL_WEEKDAYS.filter(({ key }) => schedule[key]?.enabled) : [];
  if (!active.length) {
    return (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 12px", marginBottom: 12, borderRadius: 8, border: "1px solid var(--warn)", background: "var(--accent-dim)", fontSize: 12.5 }}>
        <span style={{ fontWeight: 600, color: "var(--warn)" }}>Schedule needs to be updated: no patrol days set.</span>
        <button type="button" onClick={onEdit} style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px" }}>Set schedule</button>
      </div>
    );
  }
  return (
    <div style={{ padding: "10px 12px", marginBottom: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel-alt)", fontSize: 12.5 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
        <span style={{ fontWeight: 700 }}>Schedule</span>
        <button type="button" onClick={onEdit} style={{ background: "none", border: "none", color: "var(--navy)", fontWeight: 600, fontSize: 12, cursor: "pointer", padding: 0 }}>Edit schedule</button>
      </div>
      {PATROL_WEEKDAYS.map(({ key, label }) => {
        const d = schedule[key];
        const visits = d?.enabled ? d.visits || [] : [];
        return (
          <div key={key} style={{ display: "flex", gap: 10, padding: "3px 0", color: d?.enabled ? "var(--text)" : "var(--text-dim)" }}>
            <span style={{ width: 34, fontWeight: 600 }}>{label}</span>
            <span>{d?.enabled ? (visits.length ? visits.map(visitSummaryText).join(" · ") : "no visits set") : "—"}</span>
          </div>
        );
      })}
    </div>
  );
}

// Same local/no-persistence contract as SiteGeofenceEditor above — just
// hands the finished weekly schedule to the parent's onApply.
function PatrolScheduleEditor({ initialSchedule, onApply }) {
  const [schedule, setSchedule] = useState(() => {
    const s = {};
    PATROL_WEEKDAYS.forEach(({ key }) => {
      const existing = initialSchedule?.[key];
      const visits = existing?.visits?.length ? existing.visits.map((v) => ({ ...BLANK_VISIT, ...v })) : [{ ...BLANK_VISIT }];
      s[key] = { enabled: !!existing?.enabled, visits };
    });
    return s;
  });

  function setDay(key, patch) { setSchedule((s) => ({ ...s, [key]: { ...s[key], ...patch } })); }
  function setVisit(key, i, patch) {
    setSchedule((s) => ({ ...s, [key]: { ...s[key], visits: s[key].visits.map((v, idx) => (idx === i ? { ...v, ...patch } : v)) } }));
  }
  function addVisit(key) { setSchedule((s) => ({ ...s, [key]: { ...s[key], visits: [...s[key].visits, { ...BLANK_VISIT }] } })); }
  function removeVisit(key, i) { setSchedule((s) => ({ ...s, [key]: { ...s[key], visits: s[key].visits.filter((_, idx) => idx !== i) } })); }

  // Most sites run the same pattern every day (or every day except
  // weekends) — building that out 7 times by hand is exactly the
  // friction this is for. Build one day, then push its exact visits
  // onto any other days in one click.
  const [copyFromKey, setCopyFromKey] = useState(null);
  const [copyTargets, setCopyTargets] = useState([]);
  const otherDayKeys = PATROL_WEEKDAYS.map((d) => d.key).filter((k) => k !== copyFromKey);

  function openCopyPanel(key) { setCopyFromKey(key); setCopyTargets([]); }
  function closeCopyPanel() { setCopyFromKey(null); setCopyTargets([]); }
  function toggleCopyTarget(key) {
    setCopyTargets((t) => (t.includes(key) ? t.filter((k) => k !== key) : [...t, key]));
  }
  function applyCopy() {
    setSchedule((s) => {
      const next = { ...s };
      copyTargets.forEach((key) => {
        next[key] = { enabled: true, visits: s[copyFromKey].visits.map((v) => ({ ...v })) };
      });
      return next;
    });
    closeCopyPanel();
  }

  const toggleBtnStyle = (on) => ({
    padding: "6px 10px", fontSize: 11.5, fontWeight: 600, border: "none", cursor: "pointer",
    background: on ? "var(--navy)" : "var(--panel)", color: on ? "#fff" : "var(--text)",
  });

  return (
    <div>
      {PATROL_WEEKDAYS.map(({ key, label }) => {
        const d = schedule[key];
        return (
          <div key={key} style={{ padding: "9px 0", borderBottom: "1px solid var(--border)" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, marginBottom: d.enabled ? 8 : 0 }}>
              <input type="checkbox" checked={d.enabled} onChange={(e) => setDay(key, { enabled: e.target.checked })} /> {label}
            </label>
            {d.enabled && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingLeft: 20 }}>
                {d.visits.map((v, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <select
                      value={v.type}
                      onChange={(e) => setVisit(key, i, { type: e.target.value, mode: e.target.value === "patrol" ? "anytime" : "specific" })}
                      style={{ ...selectStyle, width: 120 }}
                    >
                      {VISIT_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>

                    {v.type === "patrol" ? (
                      <>
                        <div style={{ display: "inline-flex", border: "1px solid var(--border)", borderRadius: 7, overflow: "hidden" }}>
                          <button type="button" onClick={() => setVisit(key, i, { mode: "anytime" })} style={toggleBtnStyle(v.mode === "anytime")}>Any time</button>
                          <button type="button" onClick={() => setVisit(key, i, { mode: "specific" })} style={toggleBtnStyle(v.mode === "specific")}>Specific time</button>
                        </div>
                        {v.mode === "anytime" ? (
                          <>
                            <select value={v.count} onChange={(e) => setVisit(key, i, { count: Number(e.target.value) })} style={{ ...selectStyle, width: 120 }}>
                              {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n} patrol{n > 1 ? "s" : ""}</option>)}
                            </select>
                            {/* From and to stay together on one row. */}
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                              <Time24Input value={v.start} onChange={(e) => setVisit(key, i, { start: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                              <span style={{ fontSize: 12, color: "var(--text-dim)" }}>to</span>
                              <Time24Input value={v.end} onChange={(e) => setVisit(key, i, { end: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                            </span>
                          </>
                        ) : (
                          <Time24Input value={v.time} onChange={(e) => setVisit(key, i, { time: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                        )}
                      </>
                    ) : (
                      // Lock-up / Unlock / Escort / Withdrawal all share this
                      // same shape: either one exact time, or a window within
                      // which it should happen (moment left flexible) —
                      // no headcount, since each of these is one occurrence.
                      <>
                        <div style={{ display: "inline-flex", border: "1px solid var(--border)", borderRadius: 7, overflow: "hidden" }}>
                          <button type="button" onClick={() => setVisit(key, i, { mode: "specific" })} style={toggleBtnStyle(v.mode === "specific")}>Specific time</button>
                          <button type="button" onClick={() => setVisit(key, i, { mode: "window" })} style={toggleBtnStyle(v.mode === "window")}>Time window</button>
                        </div>
                        {v.mode === "window" ? (
                          <>
                            {/* From and to stay together on one row. */}
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                              <Time24Input value={v.start} onChange={(e) => setVisit(key, i, { start: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                              <span style={{ fontSize: 12, color: "var(--text-dim)" }}>to</span>
                              <Time24Input value={v.end} onChange={(e) => setVisit(key, i, { end: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                            </span>
                          </>
                        ) : (
                          <Time24Input value={v.time} onChange={(e) => setVisit(key, i, { time: e.target.value })} style={{ ...selectStyle, width: 105 }} />
                        )}
                      </>
                    )}

                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
                      <input
                        type="number" min={0} step={5}
                        value={v.durationMinutes}
                        onChange={(e) => setVisit(key, i, { durationMinutes: e.target.value })}
                        placeholder="mins"
                        title="Expected time on site (minutes)"
                        style={{ ...selectStyle, width: 64 }}
                      />
                      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>min onsite</span>
                    </span>

                    <button type="button" onClick={() => removeVisit(key, i)} disabled={d.visits.length === 1} title="Remove this visit" style={{ background: "none", border: "none", color: d.visits.length === 1 ? "var(--text-dim)" : "var(--breach)", cursor: d.visits.length === 1 ? "default" : "pointer", padding: 4 }}>
                      <X size={14} />
                    </button>
                  </div>
                ))}
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" onClick={() => addVisit(key)} style={{ ...secondaryBtn, padding: "6px 10px", fontSize: 11.5 }}>+ Add visit</button>
                  <button type="button" onClick={() => (copyFromKey === key ? closeCopyPanel() : openCopyPanel(key))} style={{ ...secondaryBtn, padding: "6px 10px", fontSize: 11.5 }}>
                    <Copy size={12} /> Copy to other days
                  </button>
                </div>

                {copyFromKey === key && (
                  <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 10, background: "var(--panel-alt)", maxWidth: 420 }}>
                    <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 8 }}>Copy {label}'s visits to:</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
                      {otherDayKeys.map((k) => {
                        const dLabel = PATROL_WEEKDAYS.find((d) => d.key === k)?.label;
                        const checked = copyTargets.includes(k);
                        return (
                          <label key={k} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 9px", borderRadius: 999, border: "1px solid var(--border)", background: checked ? "var(--accent-dim)" : "var(--panel)", fontSize: 11.5, cursor: "pointer" }}>
                            <input type="checkbox" checked={checked} onChange={() => toggleCopyTarget(k)} /> {dLabel}
                          </label>
                        );
                      })}
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" onClick={() => setCopyTargets(otherDayKeys)} style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11 }}>Select all</button>
                      <button type="button" onClick={closeCopyPanel} style={{ ...secondaryBtn, padding: "5px 10px", fontSize: 11 }}>Cancel</button>
                      <button type="button" onClick={applyCopy} disabled={!copyTargets.length} style={{ ...primaryBtn, padding: "5px 10px", fontSize: 11, opacity: copyTargets.length ? 1 : 0.5 }}>Apply</button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
      <button onClick={() => onApply(schedule)} style={{ ...primaryBtn, marginTop: 12 }}>Use this schedule</button>
    </div>
  );
}

// Permanent Patrol Sites — the contracted, visited-on-a-recurring-basis
// sites (see PERMANENT_PATROL_SITES_KEY's own comment for why these are
// a separate record from the alarm-response Sites section above, not an
// add-on to it). One form covers everything for a site — customer,
// name, address, notes, region, geofence, schedule — and is submitted
// together in one save, so the Location/Schedule panels below are just
// local sub-editors feeding back into this same form, never persisting
// anything on their own.
const PERMANENT_PATROL_SITE_IMPORT_FIELDS = [
  { key: "customer", match: (h) => h.includes("customer") || h.includes("client") },
  { key: "name", match: (h) => h === "sitename" || h === "name" },
  { key: "address", match: (h) => h === "address" },
  { key: "notes", match: (h) => h.includes("note") },
  { key: "region", match: (h) => h === "run" || h === "zone" || h === "region" || h.includes("run") || h.includes("zone") || h.includes("region") },
  { key: "days", match: (h) => h.includes("day") && !h.includes("daily") },
  { key: "patrolsPerDay", match: (h) => h.includes("frequency") || (h.includes("patrol") && (h.includes("day") || h.includes("visit"))) },
  { key: "timeFrom", match: (h) => h.includes("from") || h.includes("start") },
  { key: "timeTo", match: (h) => h.includes("to") || h.includes("end") || h.includes("finish") },
];

// Reads a free-text "days" cell into weekday keys — "Mon,Wed,Fri",
// "Monday/Wednesday", "Mon-Fri" (a range) and "Daily"/"Every day" are
// all accepted, since that's realistically how an existing spreadsheet
// of patrol sites would have this column written, not as a fixed code.
function parseDaysCell(text) {
  const raw = String(text || "").toLowerCase().trim();
  if (!raw) return [];
  if (raw.includes("daily") || raw.includes("every day") || raw.includes("everyday")) {
    return PATROL_WEEKDAYS.map((d) => d.key);
  }
  const order = PATROL_WEEKDAYS.map((d) => d.key);
  const tokens = raw.split(/[,;/&]+|\sand\s/).map((t) => t.trim()).filter(Boolean);
  const keys = new Set();
  tokens.forEach((tok) => {
    const range = tok.match(/^([a-z]+)\s*-\s*([a-z]+)$/);
    if (range) {
      const startIdx = order.findIndex((k) => range[1].startsWith(k));
      const endIdx = order.findIndex((k) => range[2].startsWith(k));
      if (startIdx !== -1 && endIdx !== -1) {
        for (let i = startIdx; i <= endIdx; i++) keys.add(order[i]);
        return;
      }
    }
    const idx = order.findIndex((k) => tok.startsWith(k));
    if (idx !== -1) keys.add(order[idx]);
  });
  return [...keys];
}

// Builds the same per-weekday schedule shape PatrolScheduleEditor edits,
// from whatever Days/Patrols-per-day/Time-from/Time-to columns a row
// has. Returns null (schedule left unset, same as a manually-added site
// with no schedule yet) when the row names no days at all — the
// spreadsheet isn't required to carry this; it can always be filled in
// per-site afterward.
function buildScheduleFromRow(get) {
  const days = parseDaysCell(get("days"));
  if (!days.length) return null;
  const count = Math.max(1, Math.min(6, Number(get("patrolsPerDay")) || 1));
  const timeFrom = get("timeFrom");
  const timeTo = get("timeTo");
  const hasWindow = !!(timeFrom && timeTo);
  const visit = { ...BLANK_VISIT, type: "patrol", mode: "anytime", count, start: hasWindow ? timeFrom : "", end: hasWindow ? timeTo : "" };
  const schedule = {};
  PATROL_WEEKDAYS.forEach(({ key }) => {
    schedule[key] = days.includes(key) ? { enabled: true, visits: [{ ...visit }] } : { ...BLANK_DAY_SCHEDULE };
  });
  return schedule;
}

// A second, richer import shape: a two-sheet workbook — one sheet of
// sites, one of schedule rows (several rows per site, each one visit
// pattern) — matching how other patrol-management platforms export this
// data, rather than the one-row-per-site format buildScheduleFromRow
// above handles. Detected by sheet name; see PermanentPatrolSitesImport's
// handleFile for where this branches off from the plain single-sheet path.
const PATROL_SITES_SHEET_FIELDS = [
  { key: "status", match: (h) => h === "status" },
  { key: "name", match: (h) => h.includes("sitename") || h === "name" },
  { key: "customer", match: (h) => h.includes("customer") || h.includes("client") },
  { key: "address", match: (h) => h === "address" },
  { key: "city", match: (h) => h === "city" || h.includes("suburb") },
  { key: "state", match: (h) => h.includes("state") },
  { key: "postcode", match: (h) => h.includes("postcode") || h.includes("postalcode") || h.includes("zip") },
  { key: "country", match: (h) => h.includes("country") },
  { key: "expectedMinutes", match: (h) => h.includes("expected") && h.includes("time") },
  { key: "notes", match: (h) => h.includes("instruction") || h.includes("note") },
];
const PATROL_SCHEDULE_SHEET_FIELDS = [
  { key: "status", match: (h) => h === "status" },
  { key: "name", match: (h) => h.includes("sitename") },
  { key: "customer", match: (h) => h.includes("customer") || h.includes("client") },
  { key: "visitType", match: (h) => h.includes("visittype") || (h.includes("visit") && h.includes("type")) },
  { key: "days", match: (h) => h.includes("day") },
  { key: "startTime", match: (h) => h.includes("start") },
  { key: "endTime", match: (h) => h.includes("end") },
  { key: "numberOfVisits", match: (h) => h.includes("number") && h.includes("visit") },
  { key: "expectedMinutes", match: (h) => h.includes("expected") && h.includes("time") },
];

// StartTime/EndTime in this format come through as Excel's native
// fraction-of-a-day time serials (0.5 = noon), not "HH:MM" text — already
// a plain "HH:MM" string is passed through as-is in case a future export
// ever writes it that way instead.
function excelTimeToHHMM(value) {
  if (typeof value === "string" && /^\d{1,2}:\d{2}/.test(value.trim())) return value.trim().slice(0, 5);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  const totalMinutes = Math.round(n * 24 * 60) % 1440;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// The sheet's own VisitType only ever distinguishes lockup/unlock (our
// non-patrol types) from everything else — it doesn't separately flag a
// single exact time vs. a window the way our editor does. That's instead
// read off whether Start and End differ: most "specificTime" rows turn
// out to still carry a real window (and a visit count), not one instant,
// so this applies the same specific-vs-window rule regardless of the
// sheet's label, which keeps every row's time data intact either way.
function mapScheduleRowVisit(visitTypeRaw, startStr, endStr) {
  const vt = String(visitTypeRaw || "").trim().toLowerCase();
  const nonPatrolTypes = { lockup: "lockup", unlock: "unlock", escort: "escort", withdrawal: "withdrawal" };
  const type = nonPatrolTypes[vt] || "patrol";
  const isWindow = !!(startStr && endStr && startStr !== endStr);
  if (type === "patrol") return { type, mode: isWindow ? "anytime" : "specific" };
  return { type, mode: isWindow ? "window" : "specific" };
}

// Aggregates every (already Status=Active-filtered) schedule row matching
// one site into that site's full weekly schedule — several rows can name
// the same days, each contributing its own visit, which is exactly what
// a day's visits array is for (see PATROL_WEEKDAYS's own comment above).
function buildScheduleFromScheduleRows(rows) {
  if (!rows.length) return null;
  const schedule = {};
  PATROL_WEEKDAYS.forEach(({ key }) => { schedule[key] = { enabled: false, visits: [] }; });
  rows.forEach((r) => {
    const start = excelTimeToHHMM(r.startTime);
    const end = excelTimeToHHMM(r.endTime);
    const { type, mode } = mapScheduleRowVisit(r.visitType, start, end);
    const isWindowShape = mode === "anytime" || mode === "window";
    const visit = {
      ...BLANK_VISIT, type, mode,
      count: Math.max(1, Math.min(6, Number(r.numberOfVisits) || 1)),
      start: isWindowShape ? start : "", end: isWindowShape ? end : "",
      time: isWindowShape ? "" : (start || end),
      durationMinutes: r.expectedMinutes || "",
    };
    parseDaysCell(r.days).forEach((dayKey) => {
      schedule[dayKey].enabled = true;
      schedule[dayKey].visits.push({ ...visit });
    });
  });
  PATROL_WEEKDAYS.forEach(({ key }) => {
    if (!schedule[key].enabled) schedule[key] = { ...BLANK_DAY_SCHEDULE };
  });
  return schedule;
}

// Bulk-loads an existing spreadsheet of permanent patrol sites: each
// row's address is forward-geocoded for its map pin (default 100m
// geofence radius, same as a manually-placed one — see
// SiteGeofenceEditor), and checked against each region's drawn area
// (see RegionAreaEditor) to suggest one, same logic either way. A
// region named directly in the sheet always wins over the suggestion.
// Geocoded one row at a time with a short pause between each — this
// goes through Nominatim (see geocode.js/api/reverse-geocode.js), a
// shared public service whose usage policy asks for roughly one
// request per second, not a client hammering it with a big batch at once.
function PermanentPatrolSitesImport({ zoneAreas, permanentPatrolSites, persistPermanentPatrolSites }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    setResult(null);
    setProgress(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array" });

      // Two-sheet shape (sites + a separate schedule sheet, several rows
      // per site) — detected by sheet name, since that's the one part of
      // this format that isn't just a header to fuzzy-match. Falls
      // through to the single-sheet path below for anything else.
      const scheduleSheetName = workbook.SheetNames.find((n) => normalizeHeader(n).includes("schedule"));
      const sitesSheetName = workbook.SheetNames.find((n) => n !== scheduleSheetName && normalizeHeader(n).includes("site"));
      const isTwoSheetFormat = !!(scheduleSheetName && sitesSheetName);

      const existingKeys = new Set(permanentPatrolSites.map((r) => `${(r.name || "").trim().toLowerCase()}|${(r.address || "").trim().toLowerCase()}`));
      const seen = new Set();
      let skippedMissing = 0;
      let skippedDupe = 0;
      let geocodeFailed = 0;
      let skippedInactive = 0;
      let totalRows = 0;
      const candidates = [];

      if (isTwoSheetFormat) {
        const siteRows = XLSX.utils.sheet_to_json(workbook.Sheets[sitesSheetName], { defval: "" });
        totalRows = siteRows.length;
        const scheduleRowsRaw = XLSX.utils.sheet_to_json(workbook.Sheets[scheduleSheetName], { defval: "" });
        if (!siteRows.length) { setError("The sites sheet has no rows to import."); setBusy(false); return; }

        const siteHeaders = Object.keys(siteRows[0]);
        const siteFieldToHeader = {};
        PATROL_SITES_SHEET_FIELDS.forEach(({ key, match }) => {
          const h = siteHeaders.find((h) => match(normalizeHeader(h)));
          if (h) siteFieldToHeader[key] = h;
        });
        const scheduleHeaders = scheduleRowsRaw.length ? Object.keys(scheduleRowsRaw[0]) : [];
        const scheduleFieldToHeader = {};
        PATROL_SCHEDULE_SHEET_FIELDS.forEach(({ key, match }) => {
          const h = scheduleHeaders.find((h) => match(normalizeHeader(h)));
          if (h) scheduleFieldToHeader[key] = h;
        });
        const getSchedField = (row, key) => (scheduleFieldToHeader[key] ? row[scheduleFieldToHeader[key]] : "");
        const getSchedText = (row, key) => String(getSchedField(row, key) ?? "").trim();

        // Group active schedule rows by the same (site name + customer)
        // key used to join them to their site below.
        const scheduleBySite = new Map();
        scheduleRowsRaw.forEach((row) => {
          const status = getSchedText(row, "status");
          if (status && status.toLowerCase() !== "active") { skippedInactive++; return; }
          const key = `${getSchedText(row, "name").toLowerCase()}|${getSchedText(row, "customer").toLowerCase()}`;
          if (!scheduleBySite.has(key)) scheduleBySite.set(key, []);
          scheduleBySite.get(key).push({
            visitType: getSchedText(row, "visitType"),
            days: getSchedText(row, "days"),
            startTime: getSchedField(row, "startTime"),
            endTime: getSchedField(row, "endTime"),
            numberOfVisits: getSchedField(row, "numberOfVisits"),
            expectedMinutes: getSchedField(row, "expectedMinutes"),
          });
        });

        siteRows.forEach((row) => {
          const get = (key) => (siteFieldToHeader[key] ? String(row[siteFieldToHeader[key]] ?? "").trim() : "");
          const status = get("status");
          if (status && status.toLowerCase() !== "active") { skippedInactive++; return; }
          const name = get("name");
          const streetAddress = get("address");
          if (!name || !streetAddress) { skippedMissing++; return; }
          const city = get("city");
          const state = get("state");
          const postcode = get("postcode");
          const country = get("country");
          const address = [streetAddress, [city, state, postcode].filter(Boolean).join(" "), country && country.toUpperCase() !== "AU" ? country : "Australia"]
            .filter(Boolean).join(", ");
          const customer = get("customer");
          const dedupeKey = `${name.toLowerCase()}|${address.toLowerCase()}`;
          if (existingKeys.has(dedupeKey) || seen.has(dedupeKey)) { skippedDupe++; return; }
          seen.add(dedupeKey);
          const notesRaw = get("notes");
          const scheduleRows = scheduleBySite.get(`${name.toLowerCase()}|${customer.toLowerCase()}`) || [];
          const siteDefaultMinutes = get("expectedMinutes");
          candidates.push({
            name, address,
            customer,
            notes: notesRaw.toUpperCase() === "NULL" ? "" : notesRaw,
            region: "",
            schedule: buildScheduleFromScheduleRows(
              scheduleRows.map((r) => ({ ...r, expectedMinutes: r.expectedMinutes || siteDefaultMinutes }))
            ),
          });
        });
      } else {
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
        if (!rows.length) { setError("That file has no rows to import."); setBusy(false); return; }
        totalRows = rows.length;

        const headers = Object.keys(rows[0]);
        const fieldToHeader = {};
        PERMANENT_PATROL_SITE_IMPORT_FIELDS.forEach(({ key, match }) => {
          const h = headers.find((h) => match(normalizeHeader(h)));
          if (h) fieldToHeader[key] = h;
        });

        rows.forEach((row) => {
          const get = (key) => (fieldToHeader[key] ? String(row[fieldToHeader[key]] ?? "").trim() : "");
          const name = get("name");
          const address = get("address");
          if (!name || !address) { skippedMissing++; return; }
          const dedupeKey = `${name.toLowerCase()}|${address.toLowerCase()}`;
          if (existingKeys.has(dedupeKey) || seen.has(dedupeKey)) { skippedDupe++; return; }
          seen.add(dedupeKey);
          candidates.push({
            name, address,
            customer: get("customer"),
            notes: get("notes"),
            region: get("region"),
            schedule: buildScheduleFromRow(get),
          });
        });
      }

      let maps = null;
      try { maps = await loadGoogleMaps(); } catch (e) { /* region suggestion just won't run — geocoding still does */ }

      function suggestRegion(center) {
        if (!maps || !center) return "";
        const point = new maps.LatLng(center.lat, center.lng);
        for (const za of zoneAreas) {
          if (!za.path?.length) continue;
          const polygon = new maps.Polygon({ paths: za.path });
          if (maps.geometry.poly.containsLocation(point, polygon)) return za.zoneName;
        }
        return "";
      }

      const imported = [];
      setProgress({ done: 0, total: candidates.length });
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        let geofence = null;
        try {
          const geo = await forwardGeocode(c.address);
          if (geo) geofence = { center: { lat: geo.lat, lng: geo.lon }, radiusMeters: 100 };
          else geocodeFailed++;
        } catch (e) {
          geocodeFailed++;
        }
        imported.push({
          id: makePermanentPatrolSiteId(),
          customer: c.customer, name: c.name, address: c.address, notes: c.notes,
          region: c.region || suggestRegion(geofence?.center) || "",
          geofence, schedule: c.schedule,
          createdAt: new Date().toISOString(),
        });
        setProgress({ done: i + 1, total: candidates.length });
        if (i < candidates.length - 1) await new Promise((r) => setTimeout(r, 300));
      }

      if (imported.length) await persistPermanentPatrolSites("addMany", { records: imported });
      setResult({ imported: imported.length, skippedMissing, skippedDupe, skippedInactive, geocodeFailed, total: totalRows });
    } catch (err) {
      setError("Couldn't read that file — make sure it's a valid .xlsx, .xls, or .csv export.");
    }
    setProgress(null);
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 20, maxWidth: 620 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Import permanent patrol sites from Excel</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
            Columns recognized: Customer, Site name, Address, Notes, Region (optional — otherwise suggested from the address), Days (e.g. "Mon,Wed,Fri" or "Mon-Fri" or "Daily"), Patrols per day, Time from/to. Site name and Address are required per row — each row's address is geocoded for its map pin, so a large file can take a little while.
            <br />Also accepts a workbook with a separate "...Sites" and "...Schedule" sheet (site name, customer, address/city/state/postcode, visit type, days, start/end time, number of visits, expected time on site) — several schedule rows per site are combined into one weekly schedule, and an inactive row or site (a Status column) is skipped.
          </div>
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={busy} style={secondaryBtn}>
          <Upload size={13} /> {busy ? "Importing…" : "Choose file"}
        </button>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={handleFile} />
      </div>
      {progress && <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 10 }}>Geocoding {progress.done} of {progress.total}…</div>}
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {result && (
        <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 10 }}>
          Imported {result.imported} of {result.total} row(s).
          {result.skippedDupe > 0 && ` ${result.skippedDupe} skipped as duplicates.`}
          {result.skippedMissing > 0 && ` ${result.skippedMissing} skipped (missing site name or address).`}
          {result.skippedInactive > 0 && ` ${result.skippedInactive} skipped (marked inactive).`}
          {result.geocodeFailed > 0 && ` ${result.geocodeFailed} site(s) couldn't be geocoded automatically — set their location manually.`}
        </div>
      )}
    </div>
  );
}

// A time box that's always 24-hour ("18:30"), whatever the computer's own
// clock setting — the browser's built-in time picker follows the device's
// AM/PM preference, which isn't how shifts are worked out. Accepts "1830",
// "18.30", "6:45", "645" or "18" and tidies it to HH:MM when you leave the
// box. Calls onChange like a normal input (e.target.value) when you leave
// the box (or press Enter), with a valid time or "" when cleared.
function parseTime24(text) {
  const t = String(text || "").trim().replace(/[.\sh]/gi, ":");
  if (!t) return "";
  let h, m;
  const parts = t.split(":").filter((x) => x !== "");
  if (parts.length >= 2) { h = Number(parts[0]); m = Number(parts[1]); }
  else if (/^\d{3,4}$/.test(t)) { h = Number(t.slice(0, t.length - 2)); m = Number(t.slice(-2)); }
  else if (/^\d{1,2}$/.test(t)) { h = Number(t); m = 0; }
  else return null;
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// Best-effort convenience only — Dan already types things like "1800-0600"
// or "Night 22:00–06:00" into the free-text Shift field (see its own
// placeholder text), so this prefills the real Start/End time pickers
// from that text instead of asking for the same times twice. Never
// overwrites times someone already set explicitly.
function parseShiftTimeRange(text) {
  const m = String(text || "").match(/(\d{1,2})[:.]?(\d{2})\s*[-–to]+\s*(\d{1,2})[:.]?(\d{2})/i);
  if (!m) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return { startTime: `${pad(m[1])}:${pad(m[2])}`, endTime: `${pad(m[3])}:${pad(m[4])}` };
}

// An overnight shift (e.g. 17:30-06:00) ends the next calendar day —
// comparing "HH:MM" strings works because they're always zero-padded.
// Without this, an overnight shift's computed end lands *before* its
// start, giving it a negative/zero duration and making it look already
// over the moment it begins — mirrors shiftStartEndIso in
// api/patrol-shifts.js.
function rosteredShiftStartEndIso(date, startTime, endTime) {
  const start = `${date}T${startTime}:00`;
  if (endTime <= startTime) {
    const d = new Date(`${date}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const endDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return { start, end: `${endDate}T${endTime}:00` };
  }
  return { start, end: `${date}T${endTime}:00` };
}

function Time24Input({ value, onChange, style, ...rest }) {
  const [text, setText] = useState(value || "");
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(value || ""); setBad(false); }, [value]);
  const send = (v) => onChange?.({ target: { value: v } });
  return (
    <input
      {...rest}
      type="text"
      inputMode="numeric"
      placeholder="HH:MM"
      maxLength={5}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      onBlur={() => {
        const v = parseTime24(text);
        if (v === null) { setBad(true); return; }
        setBad(false);
        setText(v);
        if (v !== (value || "")) send(v);
      }}
      title={bad ? "Use 24-hour time, e.g. 06:45 or 18:30" : "24-hour time, e.g. 18:30"}
      style={{ ...style, fontVariantNumeric: "tabular-nums", ...(bad ? { borderColor: "var(--breach)" } : {}) }}
    />
  );
}


// Search-as-you-type on the Site Name field — type a business/place name
// (or an address), pick the right result, and it fills the Address field
// with the complete formatted address while leaving the name free to
// rename afterward. Same Google Maps API key/loader as the Regions map
// and the geofence pin (see googleMaps.js). Falls back to a plain text
// field with no suggestions if Maps fails to load — never blocks typing
// a name by hand.
//
// Google retired the classic places.Autocomplete widget for projects
// that never had the legacy Places API enabled before 1 March 2025
// (confirmed in production: "you're calling a legacy API, which is not
// enabled for your project") — so this uses its replacement,
// PlaceAutocompleteElement, which runs on Places API (New) instead.
// Unlike the old widget, this one is a self-contained custom element
// rather than something attached to a plain <input>, so until (and
// unless) it mounts successfully, a normal text input is shown
// underneath — same fallback behavior as before, never worse than a
// plain name field with no suggestions.
function PlaceSearchInput({ value, onChange, onPlaceSelected, placeholder, style }) {
  const containerRef = useRef(null);
  const elementRef = useRef(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onPlaceSelectedRef = useRef(onPlaceSelected);
  onPlaceSelectedRef.current = onPlaceSelected;
  const [widgetReady, setWidgetReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadGoogleMaps().then((maps) => {
      if (cancelled || !containerRef.current || !maps.places?.PlaceAutocompleteElement) return;
      const el = new maps.places.PlaceAutocompleteElement();
      // Australian places only (searching a business name otherwise matches
      // places all over the world).
      try { el.includedRegionCodes = ["au"]; } catch (e) { /* older widget: worldwide */ }
      if (placeholder) try { el.placeholder = placeholder; } catch (e) {}
      el.style.width = "100%";
      // The widget ships borderless/transparent by design (it's meant to
      // be dropped into a host app's own field styling) — these are its
      // documented theming hooks, set to match selectStyle so it reads
      // as one more field in this form, not a foreign component.
      el.style.setProperty("--gmpx-color-surface", "var(--panel-alt)");
      el.style.setProperty("--gmpx-color-on-surface", "var(--text)");
      el.style.setProperty("--gmpx-color-on-surface-variant", "var(--text-dim)");
      el.style.setProperty("--gmpx-font-family-base", "var(--sans)");
      el.style.setProperty("--gmpx-font-size-base", "13px");
      el.addEventListener("gmp-select", async (e) => {
        try {
          const prediction = e.placePrediction || e.detail?.placePrediction;
          const place = prediction?.toPlace?.();
          if (!place) return;
          await place.fetchFields({ fields: ["formattedAddress", "displayName", "location"] });
          const loc = place.location;
          const location = loc ? { lat: typeof loc.lat === "function" ? loc.lat() : loc.lat, lng: typeof loc.lng === "function" ? loc.lng() : loc.lng } : null;
          onPlaceSelectedRef.current?.({ address: place.formattedAddress || "", name: place.displayName || "", location });
        } catch (err) {
          console.error("Couldn't read the selected place.", err);
        }
      });
      containerRef.current.appendChild(el);
      elementRef.current = el;
      setWidgetReady(true);
    }).catch(() => {}); // no suggestions available — the fallback input below still works
    return () => {
      cancelled = true;
      if (elementRef.current) elementRef.current.remove();
    };
  }, []);

  // Keeps the widget's own text roughly in sync when the form's name
  // changes from elsewhere (e.g. switching which site is being edited,
  // or picking a place) — best-effort, since the element's exact
  // property surface is new. widgetReady is in the dependency list too:
  // Maps loads async, so the very first time this editor opens, `value`
  // can already hold an existing site's name before the widget element
  // even exists yet — without re-running once it's ready, that initial
  // sync is silently lost and the widget shows blank despite the
  // underlying form state (and the saved record) being correct the
  // whole time.
  useEffect(() => {
    if (!elementRef.current || value === undefined) return; // search-only: leave the widget's text alone
    try { elementRef.current.value = value || ""; } catch (e) {}
  }, [value, widgetReady]);

  return (
    <div>
      <div
        ref={containerRef}
        style={{
          display: widgetReady ? "block" : "none",
          border: "1px solid var(--border)",
          borderRadius: 6,
          background: "var(--panel-alt)",
          // No overflow:hidden here — the suggestions dropdown renders as
          // an overlay inside this same box, and clipping it was exactly
          // why suggestions stopped appearing after the last styling pass.
        }}
      />
      {!widgetReady && onChange && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} style={style} />}
      {!widgetReady && !onChange && <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Address search isn’t available right now — type the address below.</div>}
    </div>
  );
}

// Master-detail, same idea as RegionsManager above: a searchable/filterable
// list on the left (narrow — it's a lot of sites, most of the page's width
// shouldn't go to names and addresses), the full add/edit form on the
// right in whatever space is left, same shape as the Guard platform's own
// Sites screen.
function PermanentPatrolSitesEditor({ zones, zoneAreas, permanentPatrolSites, persistPermanentPatrolSites }) {
  const blank = { customer: "", name: "", address: "", notes: "", keyCode: "", region: "", geofence: null, schedule: null };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [regionFilter, setRegionFilter] = useState("");
  const [panel, setPanel] = useState(null); // "location" | "schedule" | null
  const showToast = useToast();
  const showConfirm = useConfirm();

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  function startAdd() { setEditingId(null); setForm(blank); setError(""); setPanel(null); setShowImport(false); setShowForm(true); }
  function startEdit(r) {
    setEditingId(r.id);
    setForm({ customer: r.customer || "", name: r.name || "", address: r.address || "", notes: r.notes || "", keyCode: r.keyCode || "", region: r.region || "", geofence: r.geofence || null, schedule: r.schedule || null });
    setError("");
    setPanel(null);
    setShowImport(false);
    setShowForm(true);
  }
  function closeForm() { setEditingId(null); setForm(blank); setError(""); setPanel(null); setShowForm(false); }

  async function save() {
    setError("");
    const name = form.name.trim();
    if (!name) { setError("Site name is required."); return; }
    if (!form.address.trim()) { setError("Address is required."); return; }
    const record = { customer: form.customer.trim(), name, address: form.address.trim(), notes: form.notes.trim(), keyCode: form.keyCode.trim(), region: form.region, geofence: form.geofence, schedule: form.schedule };
    if (editingId) {
      const existing = permanentPatrolSites.find((r) => r.id === editingId);
      const ok = await persistPermanentPatrolSites("update", { id: editingId, record: { ...record, createdAt: existing?.createdAt || new Date().toISOString() } });
      if (ok) { showToast("Site updated."); closeForm(); } else showToast("Couldn't save — try again.", "error");
    } else {
      const ok = await persistPermanentPatrolSites("add", { record: { ...record, id: makePermanentPatrolSiteId(), createdAt: new Date().toISOString() } });
      if (ok) { showToast(`"${name}" added.`); closeForm(); } else showToast("Couldn't add — try again.", "error");
    }
  }

  function remove(r) {
    showConfirm(`Delete "${r.name}"? This can't be undone.`, async () => {
      const ok = await persistPermanentPatrolSites("remove", { id: r.id });
      if (ok) { if (editingId === r.id) closeForm(); showToast("Site deleted."); }
      else showToast("Couldn't delete — try again.", "error");
    });
  }

  const q = filter.trim().toLowerCase();
  const filtered = permanentPatrolSites
    .filter((r) => !regionFilter || r.region === regionFilter)
    .filter((r) => !q || [r.name, r.address, r.customer].some((v) => (v || "").toLowerCase().includes(q)));

  return (
    <div>
      <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
        <div style={{ width: 280, flexShrink: 0, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>Sites ({permanentPatrolSites.length})</div>
            <button onClick={startAdd} style={{ ...primaryBtn, padding: "6px 12px", fontSize: 11.5 }}><MapPin size={13} /> Add</button>
          </div>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search site, customer, address…" style={selectStyle} />
          <select value={regionFilter} onChange={(e) => setRegionFilter(e.target.value)} style={selectStyle}>
            <option value="">All regions</option>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
          <button
            onClick={() => { setShowImport((v) => !v); setShowForm(false); }}
            style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px", background: showImport ? "var(--navy)" : "var(--panel)", color: showImport ? "#fff" : "var(--text)" }}
          >
            Import Excel
          </button>

          <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 600, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 10, padding: 6 }}>
            {filtered.map((r) => {
              const isSel = editingId === r.id && showForm;
              return (
                <button
                  key={r.id}
                  onClick={() => startEdit(r)}
                  style={{
                    display: "block", textAlign: "left", border: "none", borderRadius: 7, padding: "9px 10px", cursor: "pointer",
                    background: isSel ? "var(--navy)" : "transparent", color: isSel ? "#fff" : "var(--text)",
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{r.name}</div>
                  <div style={{ fontSize: 11, color: isSel ? "#B9C4D6" : "var(--text-dim)" }}>{r.customer ? `${r.customer} · ` : ""}{r.address}</div>
                </button>
              );
            })}
            {permanentPatrolSites.length === 0 && <div style={{ fontSize: 12, color: "var(--text-dim)", padding: 10 }}>No permanent patrol sites yet.</div>}
            {permanentPatrolSites.length > 0 && filtered.length === 0 && <div style={{ fontSize: 12, color: "var(--text-dim)", padding: 10 }}>No sites match.</div>}
          </div>
        </div>

        <div style={{ flex: 1, minWidth: 0 }}>
          {showImport && (
            <PermanentPatrolSitesImport zoneAreas={zoneAreas} permanentPatrolSites={permanentPatrolSites} persistPermanentPatrolSites={persistPermanentPatrolSites} />
          )}

          {!showImport && !showForm && (
            <Empty text="Select a site on the left to view or edit it, or click Add to create a new one." />
          )}

          {!showImport && showForm && (
            <div style={{ maxWidth: 560 }}>
              <SectionTitle icon={MapPin} title={editingId ? "Edit permanent patrol site" : "Add a permanent patrol site"} small />
              <div style={{ display: "flex", gap: 12 }}>
                <Field label="Site name" style={{ flex: 1 }}>
                  <input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Riverwood Business Park" style={selectStyle} />
                </Field>
                <Field label="Customer" style={{ flex: 1 }}><input value={form.customer} onChange={(e) => set("customer", e.target.value)} style={selectStyle} /></Field>
              </div>
              {/* Google search fills in the address (and the site name only if it's blank). Australia only. */}
              <Field label="Find the address">
                <PlaceSearchInput
                  placeholder="Search a street address or place in Australia"
                  onPlaceSelected={async ({ address, name, location }) => {
                      let region = "";
                      if (location) {
                        try {
                          const maps = await loadGoogleMaps();
                          region = suggestRegionForPoint(maps, zoneAreas, location);
                        } catch (e) { /* region suggestion just won't run — address/name still fill in */ }
                      }
                      setForm((f) => ({ ...f, name: f.name.trim() ? f.name : name || f.name, address: address || f.address, region: region || f.region }));
                    }}
                />
              </Field>
              <Field label="Address"><input value={form.address} onChange={(e) => set("address", e.target.value)} placeholder="Street, suburb, state" style={selectStyle} /></Field>
              <Field label="Region">
                <select value={form.region} onChange={(e) => set("region", e.target.value)} style={selectStyle}>
                  <option value="">— none —</option>
                  {zones.map((z) => <option key={z} value={z}>{z}</option>)}
                </select>
              </Field>
              <Field label="Key / access code"><input value={form.keyCode} onChange={(e) => set("keyCode", e.target.value)} placeholder="e.g. Key #14, lockbox code 2481" style={selectStyle} /></Field>
              <Field label="Notes (optional)"><textarea rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} style={{ ...selectStyle, resize: "vertical" }} /></Field>

              {panel !== "schedule" && <ScheduleOverview schedule={form.schedule} onEdit={() => setPanel("schedule")} />}
              <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                <button
                  onClick={() => setPanel(panel === "location" ? null : "location")}
                  style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px", background: panel === "location" ? "var(--navy)" : "var(--panel)", color: panel === "location" ? "#fff" : "var(--text)" }}
                >
                  {form.geofence ? "Location ✓" : "Set location"}
                </button>
                <button
                  onClick={() => setPanel(panel === "schedule" ? null : "schedule")}
                  style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px", background: panel === "schedule" ? "var(--navy)" : "var(--panel)", color: panel === "schedule" ? "#fff" : "var(--text)" }}
                >
                  {form.schedule && PATROL_WEEKDAYS.some(({ key }) => form.schedule[key]?.enabled) ? "Schedule ✓" : "Set schedule"}
                </button>
                {editingId && <button onClick={() => remove(permanentPatrolSites.find((r) => r.id === editingId))} style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px", color: "var(--breach)", borderColor: "var(--breach)" }}>Delete</button>}
              </div>
              {panel === "location" && (
                <div style={{ marginBottom: 14 }}>
                  <SiteGeofenceEditor
                    initialGeofence={form.geofence} initialAddress={form.address} zoneAreas={zoneAreas}
                    onApply={(geofence, suggestedRegion) => { setForm((f) => ({ ...f, geofence, region: f.region || suggestedRegion || f.region })); setPanel(null); }}
                  />
                </div>
              )}
              {panel === "schedule" && (
                <div style={{ marginBottom: 14 }}>
                  <PatrolScheduleEditor initialSchedule={form.schedule} onApply={(schedule) => { setForm((f) => ({ ...f, schedule })); setPanel(null); }} />
                </div>
              )}

              {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={save} style={primaryBtn}><MapPin size={14} /> {editingId ? "Save changes" : "Add site"}</button>
                <button onClick={closeForm} style={secondaryBtn}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// A run sheet is assigned to a region, and the region works like a site on
// the roster: whoever is rostered to that region on a day does its run sheet.
function RunSheetsManager({ zones, accounts, zoneAreas, permanentPatrolSites, runSheets, persistRunSheets, roster = [] }) {
  const today = dateOnlyISO(new Date());
  const rosteredToday = (region) => roster.filter((r) => r.date === today && region && (r.run || "") === region).map((r) => r.patrolmanName || "Patrolman");
  const blank = { name: "", region: "", siteIds: [], assigneeLoginName: "" };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState("");
  const [siteQuery, setSiteQuery] = useState("");
  const [todaysLogs, setTodaysLogs] = useState([]);
  const showToast = useToast();
  const showConfirm = useConfirm();

  useEffect(() => { fetchTodaysRunLogs().then(setTodaysLogs).catch(() => {}); }, []);

  const areaByZone = useMemo(() => new Map(zoneAreas.map((z) => [z.zoneName, z])), [zoneAreas]);
  const recordById = useMemo(() => new Map(permanentPatrolSites.map((r) => [r.id, r])), [permanentPatrolSites]);

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  function loadSitesInRegion() {
    if (!form.region) return;
    const ids = permanentPatrolSites.filter((r) => r.region === form.region).map((r) => r.id);
    setForm((f) => ({ ...f, siteIds: ids, name: f.name.trim() ? f.name : f.region }));
    showToast(`Loaded ${ids.length} site(s) from "${form.region}".`);
  }

  function toggleSite(id) {
    setForm((f) => ({ ...f, siteIds: f.siteIds.includes(id) ? f.siteIds.filter((x) => x !== id) : [...f.siteIds, id] }));
  }

  function moveSite(id, dir) {
    setForm((f) => {
      const idx = f.siteIds.indexOf(id);
      const next = idx + dir;
      if (idx === -1 || next < 0 || next >= f.siteIds.length) return f;
      const ids = f.siteIds.slice();
      [ids[idx], ids[next]] = [ids[next], ids[idx]];
      return { ...f, siteIds: ids };
    });
  }

  function startEdit(rs) {
    setEditingId(rs.id);
    setForm({ name: rs.name, region: rs.region || "", siteIds: rs.siteIds || [], assigneeLoginName: rs.assigneeLoginName || "" });
    setError("");
  }
  function cancelEdit() { setEditingId(null); setForm(blank); setError(""); }

  async function save() {
    setError("");
    const name = form.name.trim();
    if (!name) { setError("Run sheet name is required."); return; }
    if (!form.region) { setError("Choose the region this run sheet is assigned to."); return; }
    if (!form.siteIds.length) { setError("Add at least one site."); return; }
    if (runSheets.some((r) => r.id !== editingId && r.name.toLowerCase() === name.toLowerCase())) {
      setError("That run sheet name already exists."); return;
    }
    const runSheet = { name, region: form.region, siteIds: form.siteIds, assigneeLoginName: form.assigneeLoginName };
    if (editingId) {
      const existing = runSheets.find((r) => r.id === editingId);
      const ok = await persistRunSheets("update", { id: editingId, runSheet: { ...runSheet, createdAt: existing?.createdAt || new Date().toISOString() } });
      if (ok) { showToast("Run sheet updated."); cancelEdit(); } else showToast("Couldn't save — try again.", "error");
    } else {
      const ok = await persistRunSheets("add", { runSheet: { ...runSheet, id: makeRunSheetId(), createdAt: new Date().toISOString() } });
      if (ok) { showToast(`Run sheet "${name}" created.`); cancelEdit(); } else showToast("Couldn't create — try again.", "error");
    }
  }

  function remove(rs) {
    showConfirm(`Delete run sheet "${rs.name}"? This can't be undone.`, async () => {
      const ok = await persistRunSheets("remove", { id: rs.id });
      if (ok) { if (editingId === rs.id) cancelEdit(); showToast("Run sheet deleted."); }
      else showToast("Couldn't delete — try again.", "error");
    });
  }

  const q = siteQuery.trim().toLowerCase();
  const pickableSites = q
    ? permanentPatrolSites.filter((r) => (r.name || "").toLowerCase().includes(q) || (r.address || "").toLowerCase().includes(q))
    : permanentPatrolSites;
  const regionArea = form.region ? areaByZone.get(form.region) : null;

  return (
    <div>
      <SectionTitle icon={Navigation} title={editingId ? "Edit run sheet" : "New run sheet"} small />
      <div style={{ maxWidth: 580, marginBottom: 24 }}>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Assigned to region" style={{ flex: 1 }}>
            <select value={form.region} onChange={(e) => set("region", e.target.value)} style={selectStyle}>
              <option value="">Choose a region…</option>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </Field>
        </div>
        {form.region && (
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", margin: "-4px 0 10px" }}>
            Goes to whoever is rostered to {form.region}.{" "}
            {rosteredToday(form.region).length ? `Today: ${rosteredToday(form.region).join(", ")}.` : <span style={{ color: "var(--warn)" }}>No one is rostered there today.</span>}
          </div>
        )}
        {form.region && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
              {regionArea?.path?.length ? `Mapped area: ${regionArea.path.length}-point shape` : "No mapped area yet — set one under Regions"}
            </span>
            <button onClick={loadSitesInRegion} style={{ ...secondaryBtn, fontSize: 11.5, padding: "6px 10px" }}><Upload size={13} /> Load sites in this region</button>
          </div>
        )}
        <Field label="Run sheet name"><input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Defaults to the region name" style={selectStyle} /></Field>

        <Field label={`Sites in this run (${form.siteIds.length} selected)`}>
          <input value={siteQuery} onChange={(e) => setSiteQuery(e.target.value)} placeholder="Search permanent patrol sites to add…" style={{ ...selectStyle, marginBottom: 8 }} />
          <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 180, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 7, padding: 8 }}>
            {pickableSites.map((r) => (
              <label key={r.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, padding: "3px 0", cursor: "pointer" }}>
                <input type="checkbox" checked={form.siteIds.includes(r.id)} onChange={() => toggleSite(r.id)} />
                {r.name} <span style={{ color: "var(--text-dim)" }}>— {r.address}</span>
              </label>
            ))}
            {pickableSites.length === 0 && <div style={{ fontSize: 12, color: "var(--text-dim)" }}>No permanent patrol sites match — add some under Permanent Patrol Sites.</div>}
          </div>
        </Field>

        {form.siteIds.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10, marginBottom: 14 }}>
            {form.siteIds.map((id, i) => {
              const r = recordById.get(id);
              return (
                <div key={id} style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "6px 10px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
                  <span style={{ width: 18, height: 18, borderRadius: "50%", background: "var(--navy)", color: "#fff", fontSize: 10, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, marginTop: 2 }}>{i + 1}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div>{r ? r.name : "(site removed)"}</div>
                    {r && (
                      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                        {scheduleSummaryText(r)}{r.customer ? ` · ${r.customer}` : ""}{r.notes ? ` · ${r.notes}` : ""}
                      </div>
                    )}
                  </div>
                  <button onClick={() => moveSite(id, -1)} disabled={i === 0} title="Move up" style={{ ...iconBtn, opacity: i === 0 ? 0.4 : 1 }}>↑</button>
                  <button onClick={() => moveSite(id, 1)} disabled={i === form.siteIds.length - 1} title="Move down" style={{ ...iconBtn, opacity: i === form.siteIds.length - 1 ? 0.4 : 1 }}>↓</button>
                  <button onClick={() => toggleSite(id)} title="Remove" style={iconBtn}><X size={13} /></button>
                </div>
              );
            })}
          </div>
        )}

        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={save} style={primaryBtn}><Navigation size={14} /> {editingId ? "Save changes" : "Create run sheet"}</button>
          {editingId && <button onClick={cancelEdit} style={secondaryBtn}>Cancel</button>}
        </div>
      </div>

      <SectionTitle icon={Navigation} title={`Run sheets (${runSheets.length})`} small />
      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: 720 }}>
        {runSheets.map((rs) => {
          const today = rosteredToday(rs.region);
          const log = todaysLogs.find((l) => l.runSheetId === rs.id);
          const progress = !log ? "not started today" : log.finishedAt ? `finished ${fmtTime(log.finishedAt)}` : `started ${fmtTime(log.startedAt)} — ${log.siteVisits.length}/${(rs.siteIds || []).length} sites visited`;
          return (
            <div key={rs.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{rs.name}</div>
                <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  {(rs.siteIds || []).length} site(s) · {rs.region ? <>Region <b>{rs.region}</b> · {today.length ? `today: ${today.join(", ")}` : <span style={{ color: "var(--warn)" }}>no one rostered today</span>}</> : <span style={{ color: "var(--warn)" }}>not assigned to a region</span>}
                </div>
                <div style={{ fontSize: 11, color: log?.finishedAt ? "var(--ok)" : log ? "var(--text-dim)" : "var(--warn)" }}>Today: {progress}</div>
              </div>
              <button onClick={() => startEdit(rs)} title="Edit" style={iconBtn}><RotateCcw size={13} /></button>
              <button onClick={() => remove(rs)} title="Delete" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
            </div>
          );
        })}
        {runSheets.length === 0 && <Empty text="No run sheets yet — pick a region above, or add sites manually." />}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------
   ROSTER — date-wise / shift-wise who's working which run
---------------------------------------------------------------- */

function parseRosterDate(value) {
  if (value instanceof Date && !isNaN(value)) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  const s = String(value || "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  const parsed = new Date(s);
  if (!isNaN(parsed)) return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
  return "";
}

function fmtRosterDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-AU", { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
}

const ROSTER_IMPORT_FIELDS = [
  { key: "date", match: (h) => h === "date" || h.includes("date") },
  { key: "run", match: (h) => h === "run" || h === "zone" || h === "site" || h.includes("run") || h.includes("zone") },
  { key: "name", match: (h) => h.includes("name") },
  { key: "shift", match: (h) => h.includes("shift") || h.includes("time") || h.includes("schedul") },
  { key: "contactNumber", match: (h) => h.includes("contact") || h.includes("phone") || h.includes("mobile") },
  { key: "securityLicenceNumber", match: (h) => h.includes("licen") },
];

function RosterImport({ zones, accounts, persistRoster }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array", cellDates: true });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      if (!rows.length) { setError("That file has no rows to import."); setBusy(false); return; }

      const headers = Object.keys(rows[0]);
      const fieldToHeader = {};
      ROSTER_IMPORT_FIELDS.forEach(({ key, match }) => {
        const h = headers.find((h) => match(normalizeHeader(h)));
        if (h) fieldToHeader[key] = h;
      });

      // Each valid row becomes a "candidate" — the actual dedupe-by
      // date|run|name merge (patch a matching existing entry, or add a
      // new one) now happens server-side, against a copy of the roster
      // read fresh immediately before writing back (see the importRows op
      // in api/kv.js), instead of computed here from this tab's
      // possibly-stale `roster`. That's what a sheet re-uploaded to
      // backfill a field the first import didn't carry (e.g. a licence
      // number added later) relies on to actually patch the existing
      // entry rather than risk silently dropping something added
      // elsewhere since this tab last loaded the roster.
      let skippedMissing = 0;
      let runNotRecognized = 0;
      let badDate = 0;
      const candidateRows = [];

      rows.forEach((row) => {
        const get = (key) => (fieldToHeader[key] ? row[fieldToHeader[key]] : "");
        const date = parseRosterDate(get("date"));
        const name = String(get("name") ?? "").trim();
        const rawRun = String(get("run") ?? "").trim();
        const shift = String(get("shift") ?? "").trim();
        const contactNumber = String(get("contactNumber") ?? "").trim();
        const securityLicenceNumber = String(get("securityLicenceNumber") ?? "").trim();

        if (!name || !rawRun) { skippedMissing++; return; }
        if (!date) { badDate++; return; }

        const zoneMatch = zones.find((z) => z.toLowerCase() === rawRun.toLowerCase());
        if (!zoneMatch) runNotRecognized++;
        const run = zoneMatch || rawRun;

        const account = accounts.find((a) => a.role === "patrolman" && (a.displayName.toLowerCase() === name.toLowerCase() || a.loginName.toLowerCase() === name.toLowerCase()));

        candidateRows.push({
          date,
          run,
          patrolmanLoginName: account ? account.loginName : "",
          patrolmanName: name,
          shift: shift || (account?.shift || ""),
          contactNumber: contactNumber || (account?.contactNumber || ""),
          securityLicenceNumber: securityLicenceNumber || (account?.securityLicenceNumber || ""),
        });
      });

      let created = 0;
      let updated = 0;
      if (candidateRows.length) {
        const res = await persistRoster("importRows", { rows: candidateRows });
        if (!res.ok) { setError("Couldn't save the import — check your connection and try again."); setBusy(false); return; }
        created = res.created || 0;
        updated = res.updated || 0;
      }
      setResult({ created, updated, skippedMissing, runNotRecognized, badDate, total: rows.length });
    } catch (err) {
      setError("Couldn't read that file — make sure it's a valid .xlsx, .xls, or .csv export.");
    }
    setBusy(false);
  }

  return (
    <div style={{ padding: 14, borderRadius: 8, border: "1px dashed var(--border)", background: "var(--panel-alt)", marginBottom: 24, maxWidth: 620 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>Import roster from Excel</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
            Columns: Date, Run/Zone (or "Site"), Full Name, Shift (or "Scheduled"), Contact/Mobile number (optional), Security Licence Number (optional). One row per patrolman per date — a whole fortnight is just every date/run/name combination in one sheet. A row matching an existing date/run/name updates that entry's shift/contact/licence number instead of being skipped, so re-uploading a sheet is safe. Names matching an existing login pick up that login's contact/shift/licence number as a fallback. Run must match a run you've already added, or it's kept as typed and flagged.
          </div>
        </div>
        <button onClick={() => fileRef.current?.click()} disabled={busy} style={secondaryBtn}>
          <Upload size={13} /> {busy ? "Importing…" : "Choose file"}
        </button>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" hidden onChange={handleFile} />
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 10 }}>{error}</div>}
      {result && (
        <div style={{ color: "var(--ok)", fontSize: 12, marginTop: 10 }}>
          {result.created} entr{result.created !== 1 ? "ies" : "y"} added.
          {result.updated > 0 && ` ${result.updated} existing entr${result.updated !== 1 ? "ies" : "y"} updated (matching date/run/name).`}
          {result.runNotRecognized > 0 && ` ${result.runNotRecognized} row(s) had a run/zone that doesn't match any existing run — kept as typed.`}
          {result.badDate > 0 && ` ${result.badDate} row(s) skipped (date couldn't be read).`}
          {result.skippedMissing > 0 && ` ${result.skippedMissing} row(s) skipped (missing name or run).`}
        </div>
      )}
    </div>
  );
}

function RosterView({ zones, accounts, roster, persistRoster, publicHolidays, persistPublicHolidays }) {
  const [selectedDate, setSelectedDate] = useState(todayISO());
  const blank = { date: selectedDate, run: zones[0] || "Unassigned", patrolmanLoginName: "", patrolmanName: "", shift: "", startTime: "", endTime: "", contactNumber: "", securityLicenceNumber: "" };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState("");
  const [rosterSearch, setRosterSearch] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  const patrolmen = accounts.filter((a) => a.role === "patrolman");

  function set(field, value) { setForm((f) => ({ ...f, [field]: value })); }

  function pickPatrolman(loginName) {
    if (loginName === "__custom__") { set("patrolmanLoginName", ""); return; }
    const a = patrolmen.find((p) => p.loginName === loginName);
    setForm((f) => ({
      ...f,
      patrolmanLoginName: loginName,
      patrolmanName: a?.displayName || "",
      shift: a?.shift || f.shift,
      contactNumber: a?.contactNumber || f.contactNumber,
      securityLicenceNumber: a?.securityLicenceNumber || f.securityLicenceNumber,
    }));
  }

  function startAdd() { setEditingId(null); setForm({ ...blank, date: selectedDate }); setError(""); }
  function startEdit(entry) {
    setEditingId(entry.id);
    // Entries made before Clock-in start/end existed (or imported from
    // Excel) only ever got the free-text Shift label — backfill the real
    // time fields from it here so opening one to fix it doesn't also
    // require retyping the Shift text just to trigger the auto-parse.
    const backfill = !entry.startTime && !entry.endTime ? parseShiftTimeRange(entry.shift) : null;
    setForm({ ...entry, ...(backfill || {}) });
    setError("");
  }
  function cancelEdit() { setEditingId(null); setForm({ ...blank, date: selectedDate }); setError(""); }

  const [backfillBusy, setBackfillBusy] = useState(false);
  async function backfillAllClockTimes() {
    const candidates = roster.filter((r) => !r.startTime && !r.endTime && parseShiftTimeRange(r.shift));
    if (!candidates.length) { showToast("Nothing to fix — every entry with a parseable Shift already has clock-in times, or has none to parse."); return; }
    setBackfillBusy(true);
    let fixed = 0;
    for (const entry of candidates) {
      const parsed = parseShiftTimeRange(entry.shift);
      const r = await persistRoster("update", { id: entry.id, entry: { ...entry, ...parsed } });
      if (r?.ok) fixed++;
    }
    setBackfillBusy(false);
    showToast(`Backfilled clock-in times on ${fixed} of ${candidates.length} roster entr${candidates.length === 1 ? "y" : "ies"} from their Shift text.`);
  }

  function save() {
    setError("");
    if (!form.date || !form.run || !form.patrolmanName.trim()) { setError("Date, run, and patrolman name are required."); return; }
    const entry = { ...form, patrolmanName: form.patrolmanName.trim() };
    if (editingId) {
      persistRoster("update", { id: editingId, entry });
      showToast("Roster entry updated.");
    } else {
      persistRoster("add", { entry: { ...entry, id: `roster_${Date.now()}` } });
      showToast("Roster entry added.");
    }
    cancelEdit();
  }

  function remove(id) {
    showConfirm("Remove this roster entry?", () => {
      persistRoster("remove", { id });
      if (editingId === id) cancelEdit();
      showToast("Roster entry removed.");
    });
  }

  const forDate = roster.filter((r) => r.date === selectedDate);
  const runsToShow = Array.from(new Set([...zones, ...forDate.map((r) => r.run)]));

  // Search across patrolman, run, shift, contact number and security
  // licence number — narrows what's shown below without changing what's
  // actually on the roster for this date (same idea as the Reports tab's
  // on-screen search).
  const rq = rosterSearch.trim().toLowerCase();
  const searchedForDate = rq
    ? forDate.filter((r) => [r.patrolmanName, r.run, r.shift, r.contactNumber, r.securityLicenceNumber].some((v) => (v || "").toLowerCase().includes(rq)))
    : forDate;

  return (
    <div>
      <SectionTitle icon={CalendarDays} title="Roster" />

      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 18, flexWrap: "wrap" }}>
        <Field label="Date" style={{ marginBottom: 0 }}>
          <input type="date" value={selectedDate} onChange={(e) => { setSelectedDate(e.target.value); if (!editingId) setForm((f) => ({ ...f, date: e.target.value })); }} style={{ ...selectStyle, width: 180 }} />
        </Field>
        <button onClick={() => setSelectedDate(todayISO())} style={{ ...secondaryBtn, marginTop: 19 }}>Today</button>
        <button
          onClick={backfillAllClockTimes} disabled={backfillBusy} style={{ ...secondaryBtn, marginTop: 19 }}
          title={'For every roster entry across every date with no Clock-in start/end set, tries to parse them from its Shift text (e.g. "1800-0600") so it shows up in Timesheets.'}
        >
          {backfillBusy ? "Fixing…" : "Fix missing clock-in times"}
        </button>
      </div>

      <SectionTitle icon={UserPlus} title={editingId ? "Edit roster entry" : "Add roster entry"} small />
      <div style={{ maxWidth: 620, marginBottom: 24 }}>
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Date" style={{ width: 160 }}>
            <input type="date" value={form.date} onChange={(e) => set("date", e.target.value)} style={selectStyle} />
          </Field>
          <Field label="Run / zone" style={{ flex: 1 }}>
            <select value={form.run} onChange={(e) => set("run", e.target.value)} style={selectStyle}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
              {!zones.includes(form.run) && form.run && <option value={form.run}>{form.run}</option>}
            </select>
          </Field>
        </div>
        <Field label="Patrolman">
          <select value={form.patrolmanLoginName || "__custom__"} onChange={(e) => pickPatrolman(e.target.value)} style={selectStyle}>
            <option value="__custom__">Type a name not on this list…</option>
            {patrolmen.map((p) => <option key={p.loginName} value={p.loginName}>{p.displayName} · {p.loginName}</option>)}
          </select>
        </Field>
        {!form.patrolmanLoginName && (
          <Field label="Patrolman name">
            <input value={form.patrolmanName} onChange={(e) => set("patrolmanName", e.target.value)} placeholder="e.g. relief patrolman name" style={selectStyle} />
          </Field>
        )}
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="Shift" style={{ flex: 1 }}>
            <input
              value={form.shift}
              onChange={(e) => {
                const text = e.target.value;
                setForm((f) => {
                  const parsed = !f.startTime && !f.endTime ? parseShiftTimeRange(text) : null;
                  return { ...f, shift: text, ...(parsed || {}) };
                });
              }}
              placeholder="e.g. 1800-0600"
              style={selectStyle}
            />
          </Field>
          <Field label="Contact number" style={{ flex: 1 }}>
            <input value={form.contactNumber} onChange={(e) => set("contactNumber", e.target.value)} style={selectStyle} />
          </Field>
          <Field label="Security licence number" style={{ flex: 1 }}>
            <input value={form.securityLicenceNumber} onChange={(e) => set("securityLicenceNumber", e.target.value)} style={selectStyle} />
          </Field>
        </div>
        <div style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
          <Field label="Clock-in start" style={{ flex: 1 }}><Time24Input value={form.startTime} onChange={(e) => set("startTime", e.target.value)} style={selectStyle} /></Field>
          <Field label="Clock-in end" style={{ flex: 1 }}><Time24Input value={form.endTime} onChange={(e) => set("endTime", e.target.value)} style={selectStyle} /></Field>
          <div style={{ flex: 2, fontSize: 11, color: "var(--text-dim)", paddingBottom: 10 }}>
            Set both to let {form.patrolmanName || "this patrolman"} confirm, clock in/out, and show up in Timesheets. Leave blank for a roster entry with no clock-in tracking.
          </div>
        </div>
        {error && <div style={{ color: "var(--breach)", fontSize: 12, marginBottom: 10 }}>{error}</div>}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={save} style={primaryBtn}><UserPlus size={14} /> {editingId ? "Save changes" : "Add to roster"}</button>
          {editingId && <button onClick={cancelEdit} style={secondaryBtn}>Cancel</button>}
        </div>
      </div>

      <RosterImport zones={zones} accounts={accounts} persistRoster={persistRoster} />

      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
        <SectionTitle icon={CalendarDays} title={fmtRosterDate(selectedDate)} small />
        {forDate.length > 0 && (
          <input
            value={rosterSearch}
            onChange={(e) => setRosterSearch(e.target.value)}
            placeholder="Search patrolman, run, shift, contact…"
            style={{ ...selectStyle, marginLeft: "auto", width: 260, padding: "6px 10px", fontSize: 12 }}
          />
        )}
      </div>
      {rq && (
        <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 10 }}>
          {searchedForDate.length} of {forDate.length} shown
        </div>
      )}

      {forDate.length === 0 ? (
        <Empty text="No one rostered for this date yet — add an entry above, or import a sheet." />
      ) : searchedForDate.length === 0 ? (
        <Empty text="No roster entries match this search." />
      ) : (
        <div style={{ overflow: "auto", maxHeight: "65vh" }}>
          {runsToShow.map((run) => {
            const entries = searchedForDate.filter((r) => r.run === run);
            if (!entries.length) return null;
            return (
              <div key={run} style={{ marginBottom: 18 }}>
                <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text-dim)", marginBottom: 8 }}>{run} ({entries.length})</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {entries.map((r) => (
                    <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 8, background: "var(--panel)", border: "1px solid var(--border)" }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{r.patrolmanName}</div>
                        <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                          {r.shift || "No shift set"}{r.contactNumber ? ` · ${r.contactNumber}` : ""}{r.securityLicenceNumber ? ` · Lic ${r.securityLicenceNumber}` : ""}
                          {r.startTime && r.endTime && <span style={{ color: "var(--ok)" }}> · Clockable {r.startTime}–{r.endTime}</span>}
                        </div>
                      </div>
                      <button onClick={() => startEdit(r)} title="Edit" style={iconBtn}><RotateCcw size={13} /></button>
                      <button onClick={() => remove(r.id)} title="Delete" style={iconBtn}><Trash2 size={13} color="var(--breach)" /></button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {persistPublicHolidays && (
        <PublicHolidaysEditor publicHolidays={publicHolidays} persistPublicHolidays={persistPublicHolidays} />
      )}
    </div>
  );
}

// Weekend + public holiday SLA times (see slaWindowMinutes) apply on any
// date listed here — Manager-only, since it directly changes the SLA
// clock every job is measured against. Not shown on Control Room's own
// copy of this screen (RosterView is shared between the two).
function PublicHolidaysEditor({ publicHolidays, persistPublicHolidays }) {
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const showToast = useToast();
  const showConfirm = useConfirm();

  function add() {
    setError("");
    if (!date) { setError("Pick a date."); return; }
    if (publicHolidays.some((h) => h.date === date)) { setError("That date is already in the list."); return; }
    persistPublicHolidays([...publicHolidays, { date, name: name.trim() || "Public holiday" }]);
    setDate("");
    setName("");
    showToast("Public holiday added.");
  }

  function remove(d, n) {
    showConfirm(`Remove "${n}" (${d}) from public holidays?`, () => {
      persistPublicHolidays(publicHolidays.filter((h) => h.date !== d));
      showToast("Removed.");
    });
  }

  const sorted = publicHolidays.slice().sort((a, b) => a.date.localeCompare(b.date));

  return (
    <div style={{ maxWidth: 460, marginTop: 28, paddingTop: 20, borderTop: "1px solid var(--border)" }}>
      <SectionTitle icon={CalendarDays} title="Public holidays" small />
      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginBottom: 12 }}>
        The weekend/holiday SLA times apply on any date listed here. Pre-filled with NSW's gazetted 2026–2027 dates as a starting point — double-check against the current NSW public holidays calendar and add/remove as needed for other years.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, maxHeight: 240, overflowY: "auto" }}>
        {sorted.length === 0 && <Empty text="None added yet." />}
        {sorted.map((h) => (
          <div key={h.date} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderRadius: 7, background: "var(--panel)", border: "1px solid var(--border)", fontSize: 12.5 }}>
            <span style={{ fontFamily: "var(--mono)", color: "var(--text-dim)" }}>{h.date}</span>
            <span style={{ flex: 1 }}>{h.name}</span>
            <button onClick={() => remove(h.date, h.name)} title="Remove" style={iconBtn}><Trash2 size={12} color="var(--breach)" /></button>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ ...selectStyle, width: 160 }} />
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Labour Day" style={{ ...selectStyle, flex: 1 }} />
        <button onClick={add} style={secondaryBtn}><CalendarDays size={13} /> Add</button>
      </div>
      {error && <div style={{ color: "var(--breach)", fontSize: 12, marginTop: 8 }}>{error}</div>}
    </div>
  );
}

/* ---------------------------------------------------------------
   SHARED UI BITS
---------------------------------------------------------------- */

function SectionTitle({ icon: Icon, title, small }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: small ? 10 : 16 }}>
      <Icon size={small ? 14 : 16} color="var(--navy)" />
      <div style={{ fontSize: small ? 13 : 15, fontWeight: 700 }}>{title}</div>
    </div>
  );
}

// Every "always uppercase" text field in this app rewrites its whole
// value on each keystroke (onChange={(e) => setX(e.target.value.toUpperCase())}).
// Typing a lowercase character makes that a genuinely different string,
// so React resets the input/textarea's `.value` — and browsers drop the
// caret to the end of the field whenever `.value` is reassigned like
// that. In practice this meant editing anywhere but the very end (fixing
// a name or number in the middle of an already-filled-in phrase, say)
// felt like the cursor kept jumping away after every keystroke. Fixed
// once here: remember the caret position from the raw keystroke, then
// restore it right after the transformed value commits, via
// useLayoutEffect — before the browser paints, so there's no visible
// jump. Used in place of a plain <input>/<textarea> wherever the value is
// forced to uppercase.
function useUppercaseField(value, onChange) {
  const ref = useRef(null);
  const pendingSelection = useRef(null);
  useLayoutEffect(() => {
    const sel = pendingSelection.current;
    if (sel && ref.current) {
      ref.current.selectionStart = sel.start;
      ref.current.selectionEnd = sel.end;
      pendingSelection.current = null;
    }
  }, [value]);
  function handleChange(e) {
    pendingSelection.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
    onChange(e.target.value.toUpperCase());
  }
  return { ref, handleChange };
}

function UpperInput({ value, onChange, ...props }) {
  const { ref, handleChange } = useUppercaseField(value, onChange);
  return <input ref={ref} value={value} onChange={handleChange} {...props} />;
}

function UpperTextarea({ value, onChange, ...props }) {
  const { ref, handleChange } = useUppercaseField(value, onChange);
  return <textarea ref={ref} value={value} onChange={handleChange} {...props} />;
}

function Field({ label, children, style }) {
  return (
    <div style={{ marginBottom: 14, ...style }}>
      <div style={{ fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 5 }}>{label}</div>
      {children}
    </div>
  );
}

const selectStyle = {
  width: "100%", padding: "9px 10px", borderRadius: 6, border: "1px solid var(--border)",
  background: "var(--panel-alt)", color: "var(--text)", fontSize: 13, outline: "none",
};

const primaryBtn = {
  display: "inline-flex", alignItems: "center", gap: 7, padding: "10px 16px", borderRadius: 7,
  border: "none", background: "var(--navy)", color: "#fff", fontWeight: 700, fontSize: 12.5, cursor: "pointer",
};

const secondaryBtn = {
  display: "inline-flex", alignItems: "center", gap: 7, padding: "10px 16px", borderRadius: 7,
  border: "1px solid var(--border)", background: "var(--panel)", color: "var(--text)", fontWeight: 600, fontSize: 12.5, cursor: "pointer",
};

const backBtn = {
  display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none",
  color: "var(--text-dim)", fontSize: 12, cursor: "pointer", padding: 0, marginBottom: 6,
};

const iconBtn = {
  background: "none", border: "1px solid var(--border)", borderRadius: 6, padding: 6, cursor: "pointer",
  display: "inline-flex", alignItems: "center", justifyContent: "center",
};

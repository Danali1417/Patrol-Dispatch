// Moves long-closed jobs out of the board's polled ops:jobs blob and into
// their own per-job key (ops:jobarchive:<id>) — same idea as jobphotos.js,
// applied to the job record itself instead of just its photos. Every
// signed-in device polls ops:jobs, so keeping months of closed-out history
// in there forever both wastes that poll and risks ops:jobs eventually
// hitting Vercel's 4.5MB request/response cap.
//
// Also the point where attendance photos actually stop costing anything:
// photos are by far the largest thing this app stores, so right before a
// job is archived, its photos are emailed as a backup attachment (see
// backupAndDeletePhotos below) and then deleted from Supabase — the
// archived job keeps its text (result, activity log) forever, but the
// photo bytes don't pile up past the 48-hour window they're useful for
// in-app.
//
// Run once daily from api/daily-report.js (the only existing cron on this
// project's Hobby plan) rather than on every read — a full sweep+rewrite
// on every poll would be wasteful and racy against concurrent job edits;
// once a day is plenty for a size problem that grows over weeks, not
// minutes.

import crypto from "node:crypto";
import { isMailConfigured, getMailFrom, createMailTransporter } from "./mail.js";
import { kvGet, kvSet, kvSetSearchable, kvGetPrefixMissingSearch, kvQueryPrefix, kvDelete, claimOnce } from "./supabase.js";
import { deleteAllUnderPrefix } from "./storage.js";
import { sendPushToPatrolman } from "./push.js";
import { fmtDateTime, fmtTime, jobRevisionLabel } from "../../src/reportUtils.js";
import { JOB_ARCHIVE_PREFIX, JOB_PHOTOS_PREFIX, JOB_CHAT_PREFIX } from "./keyPrefixes.js";

// Re-exported so existing importers (daily-report.js) don't need to
// change — see keyPrefixes.js for why api/kv.js specifically imports
// these from there directly instead of from this module.
export { JOB_ARCHIVE_PREFIX, JOB_PHOTOS_PREFIX, JOB_CHAT_PREFIX };

const JOBS_KEY = "ops:jobs";

// {jobNumber, siteName, dispatchDate} — small enough to index, and
// everything Board's archive search / Logs & analysis' date range
// actually filter by. dispatchDate is a plain YYYY-MM-DD (UTC) slice,
// not timezone-aware — precise enough for "which week/month" filtering.
function searchFieldsFor(job) {
  return {
    jobNumber: job.jobNumber || "",
    siteName: job.siteName || "",
    dispatchDate: (job.dispatchTime || "").slice(0, 10),
  };
}

// Closed jobs stay on the live board for 2 days after they finish — long
// enough for Control Room to amend a result or re-send a client email —
// before moving to the archive. "Closed jobs" / "Cancelled jobs" only
// show what's still on the live board; Logs & analysis pulls the archive
// back in for anything older, so nothing is actually lost.
const ARCHIVE_AFTER_MS = 48 * 60 * 60 * 1000;

// Vercel's servers run in UTC — without this, the backup email's times
// would be shifted from what Control Room actually sees in the app.
// Same default as api/daily-report.js.
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || "Australia/Sydney";

// Runs `fn` over `items` with at most `limit` in flight at once — used
// below so a backlog of jobs to archive (each needing its own SMTP round
// trip for the photo backup, plus a couple of Supabase calls) runs
// concurrently instead of one at a time. Sequential was the actual cause
// of this whole cron timing out on a day with more than a handful of
// jobs queued up: at up to 10s per SMTP call (see createMailTransporter's
// timeouts), even a modest backlog blew straight through the 60s ceiling
// (vercel.json) before the function ever reached building or sending the
// report itself. Each item here touches its own job's keys, never a
// shared one, so running them in parallel doesn't introduce a race.
async function mapWithConcurrency(items, limit, fn) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function photoAttachmentsFor(job, photos) {
  return photos
    .map((p, i) => {
      const match = /^data:([^;]+);base64,(.*)$/.exec(p.dataUrl || "");
      if (!match) return null;
      const [, contentType, content] = match;
      const ext = contentType.split("/")[1] || "jpg";
      return { filename: `${job.jobNumber || job.id}-photo-${i + 1}.${ext}`, content, encoding: "base64", contentType };
    })
    .filter(Boolean);
}

// Emails a job's attendance photos to the company's own backup inbox and
// deletes them from Supabase — called once per job right before it's
// archived. Most jobs never reach this still needing to send: closing or
// cancelling a job already fires this same email immediately, client-side
// (see sendPhotoBackupEmail in src/App.jsx), and stamps `photosBackedUpAt`
// on success — this is just the guaranteed fallback for whatever that
// missed (a dropped connection, a job closed via "Mark as sent/closed",
// etc). Left in place (and simply retried on the next day's cron) if
// sending fails or isn't configured, so a bad send or a missing env var
// never loses the only copy of a photo.
// Best-effort cleanup for a job's full-resolution originals in Supabase
// Storage (see storage.js) — called everywhere below that the compressed
// copies in kv_store are also considered done with, so both live/die on
// the same schedule. Never allowed to fail the caller: losing track of an
// original just means no "view original" link survives, never a failed
// archive sweep.
async function cleanupOriginals(jobId) {
  try {
    await deleteAllUnderPrefix(jobId);
  } catch (err) {
    console.error(`original photo cleanup failed for job ${jobId}:`, err);
  }
}

// The actual send, split out of backupAndDeletePhotos below so a forced
// resend (see forceResendPhotoBackups) can reuse it without going through
// that function's "already backed up, don't bother re-sending" shortcut —
// that shortcut trusts sendMail() not throwing as proof of a good send,
// which doesn't hold up if the *destination address itself* was wrong: the
// send still "succeeds" (the mail relay accepted it), the job gets stamped
// as backed up, and it's stuck undeliverable at an address nobody reads.
async function sendPhotoBackupMail(job, photos, { transporter } = {}) {
  const to = process.env.JOB_BACKUP_RECIPIENTS;
  if (!to || !isMailConfigured()) return "not-configured";

  const attachments = photoAttachmentsFor(job, photos);
  if (!attachments.length) return "none";

  const subject = `Attendance photo backup — ${job.jobNumber || job.id}${job.siteName ? ` — ${job.siteName}` : ""}${jobRevisionLabel(job)}`;
  const text = [
    `Job ${job.jobNumber || job.id} — ${job.siteName || "—"}`,
    (job.reopenCount || 0) > 0 ? `This supersedes an earlier backup email for the same job — reopened and corrected since then.` : null,
    `Address: ${job.address || "—"}`,
    `Status: ${job.status === "cancelled" ? "Cancelled" : "Closed"}`,
    `Patrolman: ${job.assigneeName || "—"}`,
    `Dispatched: ${fmtDateTime(job.dispatchTime, REPORT_TIMEZONE)}`,
    `Onsite: ${fmtDateTime(job.onsiteTime, REPORT_TIMEZONE)}`,
    `Offsite: ${fmtDateTime(job.offsiteTime, REPORT_TIMEZONE)}`,
    `Outcome: ${job.reviewNotes || job.cancelReason || "—"}`,
    ``,
    `${attachments.length} attendance photo${attachments.length !== 1 ? "s" : ""} attached — this is the only copy kept once this job is archived.`,
  ].filter((l) => l !== null).join("\n");

  try {
    const send = transporter || createMailTransporter();
    await send.sendMail({ from: getMailFrom(), to, subject, text, attachments });
  } catch (err) {
    console.error(`photo backup email failed for job ${job.id}:`, err);
    return "failed";
  }
  return "sent";
}

async function backupAndDeletePhotos(job, { transporter } = {}) {
  const photosKey = `${JOB_PHOTOS_PREFIX}${job.id}`;
  const raw = await kvGet(photosKey);
  if (!raw) return "none";

  let photos;
  try { photos = JSON.parse(raw); } catch (e) { return "none"; }
  if (!Array.isArray(photos) || photos.length === 0) {
    await kvDelete(photosKey);
    await cleanupOriginals(job.id);
    return "none";
  }

  if (job.photosBackedUpAt) {
    await kvDelete(photosKey);
    await cleanupOriginals(job.id);
    return "already-sent";
  }

  const outcome = await sendPhotoBackupMail(job, photos, { transporter });
  if (outcome === "sent" || outcome === "none") {
    await kvDelete(photosKey);
    await cleanupOriginals(job.id);
  }
  return outcome;
}

// Manual, safely-re-runnable fix for jobs whose backup email "succeeded"
// (the mail relay accepted it — see sendPhotoBackupMail's own comment)
// but was actually misdirected — e.g. a typo'd JOB_BACKUP_RECIPIENTS
// address, since corrected. Those jobs are already stamped
// photosBackedUpAt, which backupAndDeletePhotos trusts at face value, so
// the normal 48h archive sweep would just delete their photos without
// ever resending. Takes explicit job numbers (never "resend everything")
// since this is for a known, specific incident, still on the live board
// (photos for an already-archived job are gone the moment it's archived —
// see backupAndDeletePhotos — so this can't help those). Re-running it is
// harmless: a job number that already has a good copy on file just sends
// a second, identical email.
export async function forceResendPhotoBackups(jobNumbers, { transporter } = {}) {
  const wanted = new Set(jobNumbers.map((n) => String(n).trim()).filter(Boolean));
  const raw = await kvGet(JOBS_KEY);
  let jobs;
  try { jobs = raw ? JSON.parse(raw) : []; } catch (e) { jobs = []; }
  if (!Array.isArray(jobs)) jobs = [];

  const results = {};
  let changed = false;
  await mapWithConcurrency(jobs, 5, async (job) => {
    if (!wanted.has(String(job.jobNumber || "").trim())) return;
    const photosRaw = await kvGet(`${JOB_PHOTOS_PREFIX}${job.id}`);
    let photos;
    try { photos = photosRaw ? JSON.parse(photosRaw) : []; } catch (e) { photos = []; }
    if (!Array.isArray(photos) || photos.length === 0) {
      results[job.jobNumber] = "no-photos-on-file";
      return;
    }
    const outcome = await sendPhotoBackupMail(job, photos, { transporter });
    results[job.jobNumber] = outcome;
    if (outcome === "sent") {
      job.photosBackedUpAt = new Date().toISOString();
      changed = true;
    }
  });

  for (const n of wanted) {
    if (!(n in results) && !jobs.some((j) => String(j.jobNumber || "").trim() === n)) {
      results[n] = "job-not-found-on-live-board";
    }
  }

  if (changed) await kvSet(JOBS_KEY, JSON.stringify(jobs));
  return results;
}

// Read-only status check, no side effects — lists every closed/cancelled
// job still on the live board with whether the app believes its photo
// backup went out (photosBackedUpAt) and when. A timestamp only proves
// the mail relay accepted the send (see sendPhotoBackupMail's own
// comment), not that it was actually delivered, so this is meant to be
// read against a known point in time (e.g. when a bad JOB_BACKUP_RECIPIENTS
// address was corrected) — anything stamped before that point is suspect
// and worth re-sending with forceResendPhotoBackups; anything after should
// be genuine. `null` means the immediate on-close send never even reported
// success, which is its own separate thing worth investigating.
export async function listPhotoBackupStatus() {
  const raw = await kvGet(JOBS_KEY);
  let jobs;
  try { jobs = raw ? JSON.parse(raw) : []; } catch (e) { jobs = []; }
  if (!Array.isArray(jobs)) jobs = [];

  const terminal = jobs.filter((j) => j.status === "emailed" || j.status === "cancelled");
  const rows = new Array(terminal.length);
  await mapWithConcurrency(terminal, 5, async (job, i) => {
    const photosRaw = await kvGet(`${JOB_PHOTOS_PREFIX}${job.id}`);
    let photoCount = 0;
    try {
      const photos = photosRaw ? JSON.parse(photosRaw) : [];
      photoCount = Array.isArray(photos) ? photos.length : 0;
    } catch (e) { /* leave at 0 */ }
    rows[i] = {
      jobNumber: job.jobNumber || job.id,
      siteName: job.siteName || "",
      status: job.status,
      closedAt: job.status === "cancelled" ? job.cancelledAt : job.emailedAt,
      photosBackedUpAt: job.photosBackedUpAt || null,
      photosOnFile: photoCount,
    };
  });
  return rows.sort((a, b) => new Date(b.closedAt || 0) - new Date(a.closedAt || 0));
}

// One-time (safe to re-run) catch-up for jobs whose photo backup email
// never went out — notably every job that got archived while outbound
// mail was blocked (see README). archiveOldJobs() above only retries a
// failed send for as long as a job is still on the live ops:jobs list;
// once a job's 48h sweep runs, it moves to the archive and drops out of
// that list for good, so a failure during that exact sweep stranded its
// photos in Supabase with no further retry ever scheduled. This instead
// walks every JOB_PHOTOS_PREFIX row not tied to a still-live job — i.e.
// exactly the ones archiveOldJobs will never look at again — and reuses
// backupAndDeletePhotos to resend and clean each one up now that mail is
// working. Capped at 500 rows per call (kvQueryPrefix's ordering is most
// recently touched first) — call again if the result reports exactly 500
// checked, since more may remain.
export async function backfillOrphanedPhotoBackups({ transporter } = {}) {
  const [liveRaw, photoRows] = await Promise.all([
    kvGet(JOBS_KEY),
    kvQueryPrefix(JOB_PHOTOS_PREFIX, { limit: 500 }),
  ]);

  let liveJobs;
  try { liveJobs = JSON.parse(liveRaw || "[]"); } catch (e) { liveJobs = []; }
  const liveIds = new Set((Array.isArray(liveJobs) ? liveJobs : []).map((j) => j.id));

  const orphaned = photoRows.filter((row) => !liveIds.has(row.key.slice(JOB_PHOTOS_PREFIX.length)));

  const counts = { sent: 0, none: 0, failed: 0, "not-configured": 0, "already-sent": 0 };
  await mapWithConcurrency(orphaned, 5, async (row) => {
    const id = row.key.slice(JOB_PHOTOS_PREFIX.length);
    const archivedRaw = await kvGet(`${JOB_ARCHIVE_PREFIX}${id}`);
    let job = null;
    try { job = archivedRaw ? JSON.parse(archivedRaw) : null; } catch (e) { job = null; }
    if (!job) job = { id }; // archive record missing/malformed — still recover the photos with whatever we've got
    const outcome = await backupAndDeletePhotos(job, { transporter });
    counts[outcome] = (counts[outcome] || 0) + 1;
  });

  return { checked: photoRows.length, orphaned: orphaned.length, ...counts };
}

// Job chat lives in its own key while a job is live (see api/kv.js) so
// the board's poll never carries chat text for jobs nobody has open —
// folded directly into the archived job record here (unlike photos,
// plain text is cheap enough to just keep forever) so it's still there
// when someone looks this job up by number later, then the live key is
// deleted since nothing will ever poll it again once archived.
async function archiveChat(job) {
  const chatKey = `${JOB_CHAT_PREFIX}${job.id}`;
  const raw = await kvGet(chatKey);
  if (!raw) return null;
  await kvDelete(chatKey);
  try {
    const chat = JSON.parse(raw);
    return Array.isArray(chat) && chat.length ? chat : null;
  } catch (e) {
    return null;
  }
}

export async function archiveOldJobs(now = new Date(), { transporter } = {}) {
  // This is meant to run exactly once a day — see this function's header
  // comment — but Vercel Cron and the manual retry link sendFailureAlert
  // prints (daily-report.js) can both end up invoking the whole handler
  // more than once on the same day, and until now nothing stopped a
  // second overlapping call from reading the same ops:jobs snapshot a
  // moment later and resending a just-sent job's photo-backup email: two
  // genuinely concurrent reads both see photosBackedUpAt still unset.
  // Claimed atomically before anything else runs, so only the first call
  // on any given UTC date actually sweeps — every other one bails out
  // immediately instead of racing it.
  const claimed = await claimOnce(`ops:archiveSweepClaim:${now.toISOString().slice(0, 10)}`);
  if (!claimed) return { archived: 0, remaining: null, skipped: "archive sweep already ran today" };

  const raw = await kvGet(JOBS_KEY);
  if (!raw) return { archived: 0, remaining: 0 };
  let jobs;
  try { jobs = JSON.parse(raw); } catch (e) { return { archived: 0, remaining: 0 }; }
  if (!Array.isArray(jobs)) return { archived: 0, remaining: 0 };

  const nowMs = now.getTime();
  const toArchive = [];
  const remaining = [];
  for (const j of jobs) {
    const isTerminal = j.status === "emailed" || j.status === "cancelled";
    // Jobs closed by an older version of the app may be missing their own
    // emailedAt/cancelledAt — falling back to dispatchTime (always set)
    // means a genuinely old, genuinely terminal job still gets swept up
    // instead of sitting on the live board forever for lack of one field.
    const terminalAt = isTerminal ? (j.status === "emailed" ? j.emailedAt : j.cancelledAt) || j.dispatchTime : null;
    if (terminalAt && nowMs - new Date(terminalAt).getTime() >= ARCHIVE_AFTER_MS) {
      toArchive.push(j);
    } else {
      remaining.push(j);
    }
  }

  const photoBackupCounts = { sent: 0, none: 0, failed: 0, "not-configured": 0, "already-sent": 0 };
  let archivedCount = 0;
  const archiveFailures = [];
  if (toArchive.length > 0) {
    // Each job gets its own try/catch — mapWithConcurrency's Promise.all
    // rejects (and stops waiting on every other in-flight job) the instant
    // any one callback throws, so one transient Supabase hiccup or
    // malformed record used to silently abort the *entire* day's sweep.
    // Caught only by daily-report.js's outer try/catch (console.error, no
    // alert), that one job then kept failing the same way every single
    // day — blocking cleanup for every other job too, indefinitely, with
    // nothing surfaced anywhere. A failed job is left in `remaining` to
    // retry tomorrow instead of taking the whole sweep down with it.
    await mapWithConcurrency(toArchive, 5, async (j) => {
      try {
        const outcome = await backupAndDeletePhotos(j, { transporter });
        photoBackupCounts[outcome] = (photoBackupCounts[outcome] || 0) + 1;
        const chat = await archiveChat(j);
        const archivedJob = chat ? { ...j, chat } : j;
        await kvSetSearchable(`${JOB_ARCHIVE_PREFIX}${j.id}`, JSON.stringify(archivedJob), searchFieldsFor(j));
        archivedCount++;
      } catch (err) {
        console.error(`archiving job ${j.jobNumber || j.id} failed, leaving it on the live board to retry tomorrow:`, err);
        archiveFailures.push(j.jobNumber || j.id);
        remaining.push(j);
      }
    });
    await kvSet(JOBS_KEY, JSON.stringify(remaining));
  }

  const backfilled = await backfillSearchFields();

  return { archived: archivedCount, archiveFailures, remaining: remaining.length, backfilled, photoBackupCounts };
}

// One-time catch-up for jobs archived before the `search` column existed
// (see README) — always queries only rows still missing it (capped),
// never the whole archive, so this stays cheap both before the backfill
// finishes and forever after (query returns nothing once none are left).
async function backfillSearchFields() {
  let rows;
  try {
    rows = await kvGetPrefixMissingSearch(JOB_ARCHIVE_PREFIX);
  } catch (e) {
    return 0;
  }
  await mapWithConcurrency(rows, 10, async (r) => {
    let job;
    try { job = JSON.parse(r.value); } catch (e) { return; }
    await kvSetSearchable(r.key, r.value, searchFieldsFor(job));
  });
  return rows.length;
}

// Run every few minutes from api/promote-scheduled-jobs.js — flips any job
// Control Room scheduled for later (status "scheduled", see NewJobForm's
// "Schedule this for later" option) over to "dispatched" once its
// scheduledFor time arrives, exactly like an immediate dispatch: the board
// and the patrolman's dashboard pick it up on their next poll, and the
// patrolman gets the same push notification a fresh dispatch sends (see
// notify-job.js) — just sent directly here instead of over HTTP, since
// this already runs server-side in the same deployment.
//
// A single read-modify-write against ops:jobs, same as archiveOldJobs
// above — acceptable for the same reason: scheduled jobs aren't being
// actively edited by a patrolman (they can't even see them yet), so the
// window for a concurrent write to collide with is small, and Control
// Room's own edits here go through the normal persist path if this
// function hasn't already run first.
export async function promoteScheduledJobs(now = new Date()) {
  const raw = await kvGet(JOBS_KEY);
  if (!raw) return { promoted: 0 };
  let jobs;
  try { jobs = JSON.parse(raw); } catch (e) { return { promoted: 0 }; }
  if (!Array.isArray(jobs)) return { promoted: 0 };

  const nowIso = now.toISOString();
  const due = jobs.filter((j) => j.status === "scheduled" && j.scheduledFor && j.scheduledFor <= nowIso);
  if (!due.length) return { promoted: 0 };

  for (const j of due) {
    j.status = "dispatched";
    j.dispatchTime = nowIso;
    j.ackToken = crypto.randomBytes(16).toString("hex");
    j.activityLog = [
      ...(j.activityLog || []),
      { ts: nowIso, actorLoginName: "system", actorName: "Scheduled dispatch", action: "Dispatched", detail: "Scheduled job popped automatically at its scheduled pop-up time" },
    ];
  }
  await kvSet(JOBS_KEY, JSON.stringify(jobs));

  const pushResults = {};
  await mapWithConcurrency(due, 5, async (j) => {
    try {
      const result = await sendPushToPatrolman(j.assigneeId, "patrolman", {
        title: `New job — ${j.jobNumber}`,
        body: `${j.siteName}${j.attendanceTime ? ` — attendance due ${fmtTime(j.attendanceTime, REPORT_TIMEZONE)}` : ""} — tap Acknowledge to confirm receipt.`,
        jobId: j.id,
        ackToken: j.ackToken,
        url: "/",
      });
      pushResults[j.jobNumber || j.id] = result;
    } catch (err) {
      console.error(`push notify failed for promoted scheduled job ${j.jobNumber || j.id}:`, err);
      pushResults[j.jobNumber || j.id] = { error: String(err?.message || err) };
    }
  });

  return { promoted: due.length, jobNumbers: due.map((j) => j.jobNumber || j.id), pushResults };
}

// Nudges a patrolman once if they haven't acknowledged a dispatched job
// within 5 minutes — same cron cadence as promoteScheduledJobs above (see
// vercel.json), checked on every tick. unackReminderSentAt marks a job as
// already reminded so this only ever fires once per job, not again on
// every later tick while it stays unacknowledged.
export async function remindUnacknowledgedJobs(now = new Date()) {
  const raw = await kvGet(JOBS_KEY);
  if (!raw) return { reminded: 0 };
  let jobs;
  try { jobs = JSON.parse(raw); } catch (e) { return { reminded: 0 }; }
  if (!Array.isArray(jobs)) return { reminded: 0 };

  const cutoff = new Date(now.getTime() - 5 * 60000).toISOString();
  const due = jobs.filter((j) =>
    j.status === "dispatched" && !j.acknowledgedAt && !j.unackReminderSentAt &&
    j.assigneeId && j.dispatchTime && j.dispatchTime <= cutoff
  );
  if (!due.length) return { reminded: 0 };

  const nowIso = now.toISOString();
  for (const j of due) j.unackReminderSentAt = nowIso;
  await kvSet(JOBS_KEY, JSON.stringify(jobs));

  const pushResults = {};
  await mapWithConcurrency(due, 5, async (j) => {
    try {
      const result = await sendPushToPatrolman(j.assigneeId, j.assigneeRole || "patrolman", {
        title: `Still waiting — ${j.jobNumber}`,
        body: `${j.siteName} hasn't been acknowledged yet. Tap Acknowledge to confirm receipt.`,
        jobId: j.id,
        ackToken: j.ackToken,
        url: "/",
      });
      pushResults[j.jobNumber || j.id] = result;
    } catch (err) {
      console.error(`unacknowledged-reminder push failed for ${j.jobNumber || j.id}:`, err);
      pushResults[j.jobNumber || j.id] = { error: String(err?.message || err) };
    }
  });

  return { reminded: due.length, jobNumbers: due.map((j) => j.jobNumber || j.id), pushResults };
}

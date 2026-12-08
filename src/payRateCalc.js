// Mirrors Guard Platform's rate_templates/rate_template_lines/rate_rules
// model: a rate template is built from lines (which days of the week it
// applies, whether it's a public-holiday-only line, a time-of-day window,
// and a $/hour rate). Hours are split at midnight and at every line's
// time boundary, and the most specific line covering each resulting
// slice wins — a holiday line beats a day-of-week line (only when the
// date is actually a public holiday), and a narrower time window beats
// an all-day one.
//
// Also duplicated at src/payRateCalc.js, word-for-word, so the Timesheets
// grid can show a live pay estimate before approval without a round
// trip — this Vercel function and the Vite client bundle can't share a
// module across that boundary. Keep both in sync if this logic changes.

function timeToMinutes(t) {
  const [h, m] = String(t || "00:00").split(":").map(Number);
  return h * 60 + (m || 0);
}

// True if a line's [startTime,endTime) window — wrapping past midnight
// when startTime > endTime, e.g. "18:00"–"06:00" — covers a given
// time-of-day in minutes. start === end means "all day".
function lineCoversTimeOfDay(line, minutesOfDay) {
  const start = timeToMinutes(line.startTime);
  const end = timeToMinutes(line.endTime);
  if (start === end) return true;
  if (start < end) return minutesOfDay >= start && minutesOfDay < end;
  return minutesOfDay >= start || minutesOfDay < end;
}

function lineWindowWidth(line) {
  const start = timeToMinutes(line.startTime);
  const end = timeToMinutes(line.endTime);
  if (start === end) return 24 * 60; // all day — the widest, least specific window
  return start < end ? end - start : 24 * 60 - start + end;
}

function isPublicHoliday(dateIso, publicHolidays) {
  return (publicHolidays || []).some((h) => h.date === dateIso);
}

function dateIsoOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// The most specific line covering one time-of-day point on a given
// date — a holiday line only competes when the date is actually a
// public holiday, and only ever beats day-of-week lines, never the
// other way around.
function bestLineFor(lines, dow, minutesOfDay, onHoliday) {
  const holidayLines = onHoliday ? lines.filter((l) => l.holiday && lineCoversTimeOfDay(l, minutesOfDay)) : [];
  const pool = holidayLines.length
    ? holidayLines
    : lines.filter((l) => !l.holiday && (l.days || []).includes(dow) && lineCoversTimeOfDay(l, minutesOfDay));
  if (!pool.length) return null;
  return pool.reduce((best, l) => (lineWindowWidth(l) < lineWindowWidth(best) ? l : best), pool[0]);
}

// Computes pay for one shift against one resolved template. breakMinutes
// is applied as a flat proportional reduction across whatever rate
// tiers the shift actually crossed, rather than guessing which exact
// minutes the break fell in.
export function computeShiftPay({ start, end, breakMinutes = 0 }, template, publicHolidays) {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!template || !Array.isArray(template.lines) || template.lines.length === 0 || !(endMs > startMs)) {
    return { totalMinutes: 0, netHours: 0, grossPay: 0, netPay: 0 };
  }
  let cursor = startMs;
  let totalMinutes = 0;
  let grossPay = 0;
  while (cursor < endMs) {
    const d = new Date(cursor);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const nextMidnight = dayStart + 24 * 3600000;
    const dayEnd = Math.min(endMs, nextMidnight);
    const dow = d.getDay();
    const onHoliday = isPublicHoliday(dateIsoOf(d), publicHolidays);

    const boundaries = new Set([0, 1440]);
    for (const l of template.lines) {
      const s = timeToMinutes(l.startTime);
      const e = timeToMinutes(l.endTime);
      if (s !== e) { boundaries.add(s); boundaries.add(e); }
    }
    const dayStartMinute = Math.round((cursor - dayStart) / 60000);
    const dayEndMinute = Math.round((dayEnd - dayStart) / 60000);
    const marks = [dayStartMinute, ...[...boundaries].filter((m) => m > dayStartMinute && m < dayEndMinute).sort((a, b) => a - b), dayEndMinute];

    for (let i = 0; i < marks.length - 1; i++) {
      const segStart = marks[i];
      const segEnd = marks[i + 1];
      const line = bestLineFor(template.lines, dow, (segStart + segEnd) / 2, onHoliday);
      const rate = line ? Number(line.rate) || 0 : 0;
      const minutes = segEnd - segStart;
      totalMinutes += minutes;
      grossPay += rate * (minutes / 60);
    }
    cursor = dayEnd;
  }
  const keepFraction = totalMinutes > 0 ? Math.max(0, totalMinutes - breakMinutes) / totalMinutes : 0;
  return {
    totalMinutes: Math.round(totalMinutes),
    netHours: Math.round(Math.max(0, totalMinutes - breakMinutes) / 60 * 100) / 100,
    grossPay: Math.round(grossPay * 100) / 100,
    netPay: Math.round(grossPay * keepFraction * 100) / 100,
  };
}

// Precedence, exactly matching Guard Platform's own rule: guard+run >
// run > guard > company default — a run-wide rate (e.g. hazard pay for
// everyone at that run) outranks an individual guard's own default,
// but a rule naming both that guard and that run outranks everything.
// Among rules at the same specificity, the one with the latest
// effectiveFrom on or before the shift's date wins.
export function resolveRateRule(rules, { dateIso, staffLoginName, run }) {
  const candidates = (rules || []).filter(
    (r) => r.effectiveFrom <= dateIso && (!r.staffLoginName || r.staffLoginName === staffLoginName) && (!r.run || r.run === run)
  );
  if (!candidates.length) return null;
  const specificity = (r) => (r.staffLoginName && r.run ? 3 : r.run ? 2 : r.staffLoginName ? 1 : 0);
  candidates.sort((a, b) => specificity(b) - specificity(a) || b.effectiveFrom.localeCompare(a.effectiveFrom));
  return candidates[0];
}

// Scrolling "can't miss it" reminders for Control Room (the operator
// role, and Dan's manager pilot — see isDanLogin's own comment in
// App.jsx) only — never fetched by, or shown to, patrolman/provider
// logins. Dan writes them from the Notices panel; any operator or
// manager reads the full list so the ticker (and the panel's
// Live/Scheduled/Expired view) can work out which ones are current. A
// notice only counts as "live" while now falls in [showFrom, showUntil)
// — see src/controlRoomNotices.js's noticeStatus, used identically on
// both the ticker and the management list.

import { requireRole } from "./_lib/auth.js";
import { kvGet, kvSet } from "./_lib/supabase.js";

const NOTICES_KEY = "ops:controlRoomNotices";

function isDanLogin(session) {
  return session.role === "manager" && session.loginName.trim().toLowerCase() === "dan";
}

async function loadNotices() {
  const raw = await kvGet(NOTICES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}
async function saveNotices(notices) {
  await kvSet(NOTICES_KEY, JSON.stringify(notices));
}

function makeNoticeId() {
  return `notice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const session = await requireRole(req, res, ["manager", "operator"]);
    if (!session) return;
    try {
      const notices = await loadNotices();
      return res.status(200).json({ notices });
    } catch (err) {
      console.error("notices GET failed:", err);
      return res.status(500).json({ error: String(err?.message || err) });
    }
  }

  if (req.method === "POST") {
    const session = await requireRole(req, res, ["manager"]);
    if (!session) return;
    if (!isDanLogin(session)) return res.status(403).json({ error: "Not available on this account yet" });

    const { mode } = req.body || {};

    if (mode === "create") {
      const { text, showFrom, showUntil } = req.body || {};
      if (!text?.trim() || !showFrom || !showUntil) return res.status(400).json({ error: "Notice text, show-from, and show-until are required." });
      if (new Date(showUntil).getTime() <= new Date(showFrom).getTime()) return res.status(400).json({ error: `"Show until" must be after "Show from".` });
      try {
        const notices = await loadNotices();
        const notice = { id: makeNoticeId(), text: text.trim(), showFrom, showUntil, createdAt: new Date().toISOString(), createdBy: session.displayName };
        notices.push(notice);
        await saveNotices(notices);
        return res.status(200).json({ ok: true, notice });
      } catch (err) {
        console.error("notices create failed:", err);
        return res.status(500).json({ error: String(err?.message || err) });
      }
    }

    if (mode === "update") {
      const { id, text, showFrom, showUntil } = req.body || {};
      if (!id) return res.status(400).json({ error: "id is required." });
      try {
        const notices = await loadNotices();
        const idx = notices.findIndex((n) => n.id === id);
        if (idx === -1) return res.status(404).json({ error: "Notice not found." });
        const next = {
          ...notices[idx],
          text: text != null ? text.trim() : notices[idx].text,
          showFrom: showFrom || notices[idx].showFrom,
          showUntil: showUntil || notices[idx].showUntil,
        };
        if (new Date(next.showUntil).getTime() <= new Date(next.showFrom).getTime()) {
          return res.status(400).json({ error: `"Show until" must be after "Show from".` });
        }
        notices[idx] = next;
        await saveNotices(notices);
        return res.status(200).json({ ok: true, notice: notices[idx] });
      } catch (err) {
        console.error("notices update failed:", err);
        return res.status(500).json({ error: String(err?.message || err) });
      }
    }

    if (mode === "remove") {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ error: "id is required." });
      try {
        const notices = await loadNotices();
        await saveNotices(notices.filter((n) => n.id !== id));
        return res.status(200).json({ ok: true });
      } catch (err) {
        console.error("notices remove failed:", err);
        return res.status(500).json({ error: String(err?.message || err) });
      }
    }

    return res.status(400).json({ error: "Unknown mode." });
  }

  return res.status(405).json({ error: "Method not allowed" });
}

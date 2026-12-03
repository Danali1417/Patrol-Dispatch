// Lets a signed-in user send themselves a test push, so they can confirm
// alerts actually arrive on this device without waiting for a real job
// dispatch. Session-authenticated (unlike push-debug.js, which is a
// secret-gated developer tool for troubleshooting any login's delivery) —
// this only ever sends to the caller's own subscriptions.

import { requireSession } from "./_lib/auth.js";
import { sendPushToPatrolman } from "./_lib/push.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const session = await requireSession(req, res);
  if (!session) return;

  try {
    const result = await sendPushToPatrolman(session.loginName, session.role, {
      title: "Test alert",
      body: "If you can see this, job alerts are working on this device.",
      jobId: null,
      ackToken: null,
      kind: "test",
    });
    if (result.total === 0) {
      return res.status(200).json({ ok: false, error: "Alerts aren't turned on for this device yet." });
    }
    if (result.sent === 0) {
      return res.status(200).json({ ok: false, error: "Delivery failed — try turning alerts off and back on." });
    }
    return res.status(200).json({ ok: true, sent: result.sent, total: result.total });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}

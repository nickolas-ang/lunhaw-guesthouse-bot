// The guesthouse's memory: one SQLite-backed Durable Object that stores every chat,
// the owner's Telegram link, the usage counters that keep the demo within budget,
// and the email list, whose follow-up emails are sent on time by this object's alarm.
import { DurableObject } from "cloudflare:workers";
import { manilaDay, randomCode, sha256Hex } from "./util.js";
import {
  STEPS, STEP_COUNT, REAL_DAYS, NOTE_STEP, LINKS, dueAt, demoSeconds, stepEmail, confirmEmail, noteEmail,
} from "./email/sequence.js";
import { renderEmail } from "./email/templates.js";
import { sendEmail, emailReady, emailDailyLimit } from "./email/resend.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const ALERT_COOLDOWN = 10 * 60000; // same kind of alert for the same chat at most every 10 minutes
const HISTORY_FOR_AI = 20;

// Email list
const TOKEN_ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LIVE = ["active", "completed", "kept", "booked"]; // confirmed people the owner may still email personally
const SUPPRESSED = ["bounced", "complained", "invalid"]; // never email these again
const PENDING_TTL = 7 * DAY; // unconfirmed sign-ups are deleted after a week
const BATCH = 25; // emails per alarm run
const LEASE = 10 * 60000; // a contact is held this long while its email is being sent
const RETRY_DELAYS = [5 * 60000, 30 * 60000, 2 * HOUR, 6 * HOUR];
const REPLY_WINDOW = 15 * 60000; // after tapping Reply, the owner's next message is for that guest for this long
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Inn extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  migrate() {
    const statements = [
      `CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ip_hash TEXT,
        language TEXT,
        guest_name TEXT,
        status TEXT NOT NULL DEFAULT 'bot',
        booking_json TEXT,
        booking_status TEXT,
        booking_at INTEGER,
        booking_alerted_json TEXT,
        last_alert_type TEXT,
        last_alert_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conv_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        text_en TEXT,
        topic TEXT,
        intent TEXT,
        answered INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, id)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at)`,
      `CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, n INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS tg_links (message_id INTEGER PRIMARY KEY, conv_id TEXT NOT NULL, kind TEXT, created_at INTEGER NOT NULL)`,
      // Email list: one row per address. `id` is the secret token in email links; `ref` links a reader to their chat.
      `CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        ref TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        status TEXT NOT NULL,
        demo INTEGER NOT NULL DEFAULT 1,
        source TEXT,
        round INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        confirm_sent_at INTEGER,
        confirm_count INTEGER NOT NULL DEFAULT 0,
        confirmed_at INTEGER,
        next_step INTEGER,
        next_at INTEGER,
        last_sent_at INTEGER,
        sent_count INTEGER NOT NULL DEFAULT 0,
        clicks INTEGER NOT NULL DEFAULT 0,
        last_click_at INTEGER,
        hot_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        ip_hash TEXT,
        conv_id TEXT,
        ended_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_contacts_due ON contacts(status, next_at)`,
      `CREATE TABLE IF NOT EXISTS email_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contact_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        step INTEGER,
        round INTEGER,
        subject TEXT,
        resend_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        at INTEGER NOT NULL,
        opened_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_email_log_resend ON email_log(resend_id)`,
      `CREATE INDEX IF NOT EXISTS idx_email_log_at ON email_log(at)`,
      `CREATE TABLE IF NOT EXISTS email_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contact_id TEXT,
        at INTEGER NOT NULL,
        type TEXT NOT NULL,
        step INTEGER,
        detail TEXT,
        ext_id TEXT UNIQUE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_email_events_at ON email_events(at)`,
      `CREATE INDEX IF NOT EXISTS idx_email_events_contact ON email_events(contact_id, type)`,
    ];
    for (const s of statements) this.sql.exec(s);
    // Added in v1.1: which email reader a chat came from.
    let cols = [];
    try { cols = this.rows("PRAGMA table_info(conversations)").map((c) => c.name); } catch { /* fall through */ }
    if (!cols.includes("lead_id")) {
      try { this.sql.exec("ALTER TABLE conversations ADD COLUMN lead_id TEXT"); } catch { /* already there */ }
    }
    if (this.env.MOCK === "1") {
      this.sql.exec("CREATE TABLE IF NOT EXISTS mock_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT NOT NULL)");
    }
  }

  // ---------- small helpers ----------

  rows(query, ...args) {
    return this.sql.exec(query, ...args).toArray();
  }

  first(query, ...args) {
    return this.rows(query, ...args)[0] || null;
  }

  getSetting(key) {
    return this.first("SELECT value FROM settings WHERE key = ?", key)?.value ?? null;
  }

  setSetting(key, value) {
    if (value === null || value === undefined) this.sql.exec("DELETE FROM settings WHERE key = ?", key);
    else this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, String(value));
  }

  // Count one use of `key`; false when the limit is already reached.
  bump(key, limit, ttlMs, now) {
    const row = this.first("SELECT n, expires_at FROM counters WHERE key = ?", key);
    if (!row || row.expires_at <= now) {
      this.sql.exec("INSERT OR REPLACE INTO counters (key, n, expires_at) VALUES (?, 1, ?)", key, now + ttlMs);
      return true;
    }
    if (row.n >= limit) return false;
    this.sql.exec("UPDATE counters SET n = n + 1 WHERE key = ?", key);
    return true;
  }

  async ipHash(ip) {
    let salt = this.getSetting("salt");
    if (!salt) {
      salt = randomCode(24);
      this.setSetting("salt", salt);
    }
    return (await sha256Hex(salt + ":" + ip)).slice(0, 16);
  }

  conversation(id) {
    return this.first("SELECT * FROM conversations WHERE id = ?", id);
  }

  publicConv(c) {
    if (!c) return null;
    return {
      id: c.id,
      code: c.code,
      language: c.language,
      guestName: c.guest_name,
      status: c.status,
      booking: c.booking_json ? JSON.parse(c.booking_json) : {},
      bookingStatus: c.booking_status,
    };
  }

  // ---------- guest side ----------

  async beginTurn({ session, text, ip, limits, lead }) {
    const now = Date.now();
    this.sql.exec("DELETE FROM counters WHERE expires_at <= ?", now);
    let conv = this.conversation(session);
    if (conv) {
      const { n } = this.first("SELECT COUNT(*) AS n FROM messages WHERE conv_id = ? AND role = 'guest'", session);
      if (n >= limits.perChat) return { ok: false, reason: "chat", waiting: conv.status === "waiting_staff" };
    }
    const ipHash = await this.ipHash(ip);
    if (!this.bump(`ip:${ipHash}:${Math.floor(now / HOUR)}`, limits.perIpHour, HOUR, now)) {
      return { ok: false, reason: "ip", waiting: conv?.status === "waiting_staff" };
    }
    if (!this.bump(`ai:${manilaDay(now)}`, limits.perDay, 2 * DAY, now)) {
      return { ok: false, reason: "day", waiting: conv?.status === "waiting_staff" };
    }
    if (!conv) {
      let code;
      do code = randomCode(4); while (this.first("SELECT 1 FROM conversations WHERE code = ?", code));
      this.sql.exec(
        "INSERT INTO conversations (id, code, created_at, updated_at, ip_hash) VALUES (?, ?, ?, ?, ?)",
        session, code, now, now, ipHash,
      );
      conv = this.conversation(session);
    }
    // A reader who came from one of our emails: remember which chat is theirs.
    if (lead && !conv.lead_id) {
      const contact = this.first("SELECT id FROM contacts WHERE ref = ?", lead);
      if (contact) {
        this.sql.exec("UPDATE conversations SET lead_id = ? WHERE id = ?", contact.id, session);
        this.sql.exec("UPDATE contacts SET conv_id = ?, updated_at = ? WHERE id = ?", session, now, contact.id);
        this.emailEvent(contact.id, "chat");
      }
    }
    this.sql.exec("INSERT INTO messages (conv_id, at, role, text) VALUES (?, ?, 'guest', ?)", session, now, text);
    this.sql.exec("UPDATE conversations SET updated_at = ? WHERE id = ?", now, session);
    const history = this.rows(
      "SELECT role, text FROM (SELECT id, role, text FROM messages WHERE conv_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id",
      session, HISTORY_FOR_AI,
    );
    return { ok: true, history, conv: this.publicConv(conv), now };
  }

  finishTurn({ session, result, failed }) {
    const now = Date.now();
    const conv = this.conversation(session);
    if (!conv) return { alert: null };

    // Notes on the guest's latest message (English version, topic) for summaries.
    const lastGuest = this.first("SELECT id, text FROM messages WHERE conv_id = ? AND role = 'guest' ORDER BY id DESC LIMIT 1", session);
    if (lastGuest) {
      this.sql.exec(
        "UPDATE messages SET text_en = ?, topic = ?, intent = ?, answered = ? WHERE id = ?",
        result.guest_message_en || lastGuest.text, result.topic, result.intent, result.answered_from_sheet ? 1 : 0, lastGuest.id,
      );
    }
    this.sql.exec(
      "INSERT INTO messages (conv_id, at, role, text, text_en, topic, intent, answered) VALUES (?, ?, 'bot', ?, ?, ?, ?, ?)",
      session, now, result.reply, result.reply_en, result.topic, result.intent, result.answered_from_sheet ? 1 : 0,
    );

    const oldBooking = conv.booking_json ? JSON.parse(conv.booking_json) : {};
    const booking = { ...oldBooking, ...(result.booking || {}) };
    const guestName = booking.guest_name || conv.guest_name || null;

    let alert = null;
    if (failed) alert = "error";
    else if (result.intent === "emergency") alert = "emergency";
    else if (result.intent === "complaint") alert = "complaint";
    else if (result.intent === "human_requested") alert = "human";
    else if (result.booking_ready && booking.check_in && booking.check_out && booking.room) {
      const snapshot = JSON.stringify(booking);
      if (snapshot !== conv.booking_alerted_json) alert = conv.booking_alerted_json ? "booking_update" : "booking";
    } else if (!result.answered_from_sheet && result.intent !== "chitchat") alert = "unanswered";

    // Don't repeat the same alert for the same chat within a few minutes (bookings and emergencies always go out).
    if (alert && !["booking", "booking_update", "emergency"].includes(alert)
        && conv.last_alert_type === alert && now - (conv.last_alert_at || 0) < ALERT_COOLDOWN) {
      alert = null;
    }

    let status = conv.status;
    if (alert) status = "waiting_staff";
    const isBooking = alert === "booking" || alert === "booking_update";
    this.sql.exec(
      `UPDATE conversations SET
        updated_at = ?, language = ?, guest_name = ?, status = ?, booking_json = ?,
        booking_status = CASE WHEN ? THEN 'requested' ELSE booking_status END,
        booking_at = CASE WHEN ? THEN ? ELSE booking_at END,
        booking_alerted_json = CASE WHEN ? THEN ? ELSE booking_alerted_json END,
        last_alert_type = COALESCE(?, last_alert_type),
        last_alert_at = CASE WHEN ? IS NOT NULL THEN ? ELSE last_alert_at END
      WHERE id = ?`,
      now, result.language || conv.language, guestName, status, JSON.stringify(booking),
      isBooking ? 1 : 0,
      isBooking ? 1 : 0, now,
      isBooking ? 1 : 0, JSON.stringify(booking),
      alert, alert, now,
      session,
    );

    // A booking from an email reader stops their follow-up emails: no more selling to someone who's booking.
    let lead = null;
    if (conv.lead_id) {
      const contact = this.contact(conv.lead_id);
      if (contact) {
        let stopped = false;
        if (isBooking && ["active", "completed", "kept"].includes(contact.status)) {
          stopped = contact.status === "active";
          this.sql.exec(
            "UPDATE contacts SET status = 'booked', next_at = NULL, ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ?",
            now, now, contact.id,
          );
          this.emailEvent(contact.id, "booked");
        }
        lead = { ...this.leadInfo(this.contact(contact.id)), stopped };
      }
    }
    return {
      alert,
      conv: this.publicConv(this.conversation(session)),
      guestText: lastGuest?.text || "",
      waiting: status === "waiting_staff",
      lead,
    };
  }

  history({ session }) {
    const conv = this.conversation(session);
    if (!conv) return { messages: [], waiting: false };
    const messages = this.rows(
      "SELECT id, role, text, at FROM (SELECT id, role, text, at FROM messages WHERE conv_id = ? ORDER BY id DESC LIMIT 60) ORDER BY id",
      session,
    );
    return { messages, waiting: conv.status === "waiting_staff", handedOver: Boolean(conv.last_alert_type) };
  }

  updates({ session, after }) {
    const conv = this.conversation(session);
    if (!conv) return { messages: [], waiting: false };
    const messages = this.rows(
      "SELECT id, role, text, at FROM messages WHERE conv_id = ? AND id > ? AND role = 'staff' ORDER BY id",
      session, Number(after) || 0,
    );
    return { messages, waiting: conv.status === "waiting_staff" };
  }

  // ---------- owner side ----------

  createLinkToken() {
    const token = randomCode(24, "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789");
    this.setSetting("link_token", JSON.stringify({ token, expires: Date.now() + 30 * 60000 }));
    return token;
  }

  claimOwner({ token, chatId, name }) {
    const saved = JSON.parse(this.getSetting("link_token") || "null");
    if (!saved || saved.token !== token || saved.expires < Date.now()) return { ok: false };
    this.setSetting("link_token", null);
    this.setSetting("owner", JSON.stringify({ chatId, name: name || "", linkedAt: Date.now() }));
    return { ok: true };
  }

  owner() {
    return JSON.parse(this.getSetting("owner") || "null");
  }

  ownerAiAllowed(limit) {
    const now = Date.now();
    return this.bump(`owner-ai:${manilaDay(now)}`, limit, 2 * DAY, now);
  }

  linkTelegramMessage({ messageId, convId, kind }) {
    if (!messageId) return;
    this.sql.exec(
      "INSERT OR REPLACE INTO tg_links (message_id, conv_id, kind, created_at) VALUES (?, ?, ?, ?)",
      messageId, convId, kind || "", Date.now(),
    );
  }

  findTelegramLink(messageId) {
    return this.first("SELECT conv_id, kind FROM tg_links WHERE message_id = ?", messageId);
  }

  // After the owner taps Reply or "Email them", remember who they're answering, in case their
  // Telegram app doesn't attach the next message as a reply. kind: "guest" (id = chat id) or "email" (id = lead ref).
  setReplyTarget(target) {
    this.setSetting("reply_target", target ? JSON.stringify({ kind: target.kind, id: target.id, until: Date.now() + REPLY_WINDOW }) : null);
    if (!target) this.setSetting("reply_draft", null);
  }

  replyTarget() {
    const t = JSON.parse(this.getSetting("reply_target") || "null");
    return t && t.until > Date.now() ? t : null;
  }

  // A message the owner typed while a reply target was set. It waits for "Send" or "No, it's a question".
  saveReplyDraft({ kind, id, text, messageId }) {
    const nonce = randomCode(8, "abcdefghijkmnpqrstuvwxyz23456789");
    this.setSetting("reply_draft", JSON.stringify({ kind, id, text, messageId, nonce, until: Date.now() + REPLY_WINDOW }));
    return nonce;
  }

  takeReplyDraft(nonce) {
    const d = JSON.parse(this.getSetting("reply_draft") || "null");
    if (!d || d.nonce !== nonce || d.until < Date.now()) return null;
    this.setSetting("reply_draft", null);
    return d;
  }

  conversationById(id) {
    return this.publicConv(this.conversation(id));
  }

  conversationByCode(code) {
    const row = this.first("SELECT * FROM conversations WHERE code = ?", String(code || "").toUpperCase());
    return this.publicConv(row);
  }

  addStaffMessage({ convId, text, textEn }) {
    const now = Date.now();
    if (!this.conversation(convId)) return { ok: false };
    this.sql.exec(
      "INSERT INTO messages (conv_id, at, role, text, text_en) VALUES (?, ?, 'staff', ?, ?)",
      convId, now, text, textEn || text,
    );
    this.sql.exec("UPDATE conversations SET status = 'staff_replied', updated_at = ? WHERE id = ?", now, convId);
    return { ok: true };
  }

  setBookingStatus({ convId, status }) {
    this.sql.exec("UPDATE conversations SET booking_status = ? WHERE id = ?", status, convId);
  }

  // Numbers for the daily summary, between two times (epoch ms).
  stats({ since, until }) {
    const convIds = this.rows(
      "SELECT DISTINCT conv_id FROM messages WHERE role = 'guest' AND at >= ? AND at < ?", since, until,
    ).map((r) => r.conv_id);
    const languages = {};
    for (const id of convIds) {
      const lang = this.conversation(id)?.language || "Unknown";
      languages[lang] = (languages[lang] || 0) + 1;
    }
    const bookings = this.rows(
      "SELECT code, guest_name, booking_status FROM conversations WHERE booking_at >= ? AND booking_at < ?", since, until,
    );
    const topics = this.rows(
      `SELECT topic, COUNT(*) AS n FROM messages
       WHERE role = 'guest' AND at >= ? AND at < ? AND topic IS NOT NULL AND topic NOT IN ('greeting', 'other')
       GROUP BY topic ORDER BY n DESC LIMIT 3`,
      since, until,
    );
    const unansweredRows = this.rows(
      `SELECT m.text_en AS q, m.conv_id FROM messages m
       WHERE m.role = 'guest' AND m.answered = 0 AND m.intent NOT IN ('booking', 'human_requested', 'complaint', 'emergency')
       AND m.at >= ? AND m.at < ?`,
      since, until,
    );
    const unanswered = {};
    for (const r of unansweredRows) {
      const key = (r.q || "").trim();
      if (!key) continue;
      unanswered[key] = unanswered[key] || new Set();
      unanswered[key].add(r.conv_id);
    }
    const waiting = this.rows(
      `SELECT code, guest_name, last_alert_type, booking_status FROM conversations
       WHERE status = 'waiting_staff' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 10`,
      until - 7 * DAY,
    );
    return {
      chats: convIds.length,
      languages,
      bookings,
      topics,
      unanswered: Object.entries(unanswered)
        .map(([q, set]) => ({ q, guests: set.size }))
        .sort((a, b) => b.guests - a.guests)
        .slice(0, 5),
      waiting,
    };
  }

  // Recent chats as plain text, newest first, for the owner's "ask anything" questions.
  records({ since, maxChars }) {
    const convs = this.rows(
      "SELECT * FROM conversations WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 60", since,
    );
    const parts = [];
    let size = 0;
    for (const c of convs) {
      const msgs = this.rows(
        "SELECT role, text, text_en, at FROM messages WHERE conv_id = ? ORDER BY id DESC LIMIT 30", c.id,
      ).reverse();
      const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true });
      const head = [
        `Chat #${c.code}`,
        c.guest_name ? `guest ${c.guest_name}` : "guest name unknown",
        c.language ? `writes in ${c.language}` : "",
        `status: ${c.status === "waiting_staff" ? "WAITING FOR THE TEAM" : c.status === "staff_replied" ? "team replied" : "assistant only"}`,
        c.booking_status ? `booking ${c.booking_status}` : "",
        c.booking_json && c.booking_json !== "{}" ? `booking details ${c.booking_json}` : "",
      ].filter(Boolean).join(" · ");
      const lines = msgs.map((m) => {
        const who = m.role === "guest" ? "Guest" : m.role === "staff" ? "Team" : "Assistant";
        return `  [${fmt.format(new Date(m.at))}] ${who}: ${m.text_en || m.text}`;
      });
      const block = head + "\n" + lines.join("\n");
      if (size + block.length > maxChars) break;
      parts.push(block);
      size += block.length;
    }
    return parts.join("\n\n");
  }

  // ---------- email list and follow-up series ----------

  siteOrigin() {
    return String(this.env.SITE_URL || this.getSetting("site_origin") || "").replace(/\/+$/, "");
  }

  rememberOrigin(origin) {
    if (!this.env.SITE_URL && /^https?:\/\/[^/]+$/.test(origin || "") && origin !== this.getSetting("site_origin")) {
      this.setSetting("site_origin", origin);
    }
  }

  contact(id) {
    return this.first("SELECT * FROM contacts WHERE id = ?", id);
  }

  leadInfo(c) {
    if (!c) return null;
    return {
      ref: c.ref, name: c.name || "", email: c.email, status: c.status, demo: c.demo === 1,
      createdAt: c.created_at, confirmedAt: c.confirmed_at, clicks: c.clicks, sent: c.sent_count,
      steps: STEP_COUNT, nextStep: c.next_step, nextAt: c.next_at, hot: Boolean(c.hot_at),
    };
  }

  leadByRef(ref) {
    return this.leadInfo(this.first("SELECT * FROM contacts WHERE ref = ?", ref));
  }

  emailEvent(contactId, type, { step = null, detail = null, extId = null } = {}) {
    this.sql.exec(
      "INSERT INTO email_events (contact_id, at, type, step, detail, ext_id) VALUES (?, ?, ?, ?, ?, ?)",
      contactId, Date.now(), type, step, detail, extId,
    );
  }

  // Daily email budget (Resend's free plan allows 100 a day; the limit is set a little lower).
  emailDayKey(now) {
    return `email-day:${new Date(now).toISOString().slice(0, 10)}`;
  }

  emailsSentToday(now = Date.now()) {
    const row = this.first("SELECT n, expires_at FROM counters WHERE key = ?", this.emailDayKey(now));
    return row && row.expires_at > now ? row.n : 0;
  }

  emailCapacity(now = Date.now()) {
    return Math.max(0, emailDailyLimit(this.env) - this.emailsSentToday(now));
  }

  // Builds one email for a contact: "confirm", "step" (one of the 6) or "note" (from the owner).
  composeEmail(contact, kind, { step = null, text = "", ownerName = "" } = {}) {
    const origin = this.siteOrigin();
    const link = (key, s = step) => `${origin}/r/${contact.id}/${s}/${key}`;
    const name = contact.name || "";
    const unsubscribeUrl = `${origin}/u/${contact.id}`;
    let content;
    if (kind === "confirm") content = confirmEmail({ name, confirmUrl: `${origin}/c/${contact.id}` });
    else if (kind === "note") content = noteEmail({ name, text, ownerName, link: (key) => link(key, NOTE_STEP) });
    else content = stepEmail(step, { name, link, keepUrl: `${origin}/k/${contact.id}`, unsubscribeUrl });
    const banner = kind === "step" && contact.demo === 1
      ? `Demo speed · email ${step + 1} of ${STEP_COUNT} · in real use it arrives ${step === 0 ? "right after sign-up" : `on day ${REAL_DAYS[step]}`}`
      : "";
    const footer = {
      kind: kind === "confirm" ? "transactional" : "marketing",
      host: origin.replace(/^https?:\/\//, "") || "our website",
      unsubscribeUrl,
    };
    return { subject: content.subject, ...renderEmail({ ...content, banner, footer }) };
  }

  // Sends through Resend and keeps a log line either way.
  async deliver({ contact, kind, step = null, email, idempotencyKey, tags = [], unsubscribe = true }) {
    const headers = {};
    if (unsubscribe) {
      headers["List-Unsubscribe"] = `<${this.siteOrigin()}/u/${contact.id}>`;
      headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
    const res = await sendEmail(this.env, {
      to: contact.email, subject: email.subject, html: email.html, text: email.text, headers,
      tags: [{ name: "series", value: "bohol_guide" }, { name: "kind", value: kind }, ...tags],
      idempotencyKey,
    }, (entry) => this.mockOutboxPush(entry));
    const now = Date.now();
    if (res.ok) {
      this.bump(this.emailDayKey(now), Number.MAX_SAFE_INTEGER, 2 * DAY, now);
      this.sql.exec(
        "INSERT INTO email_log (contact_id, kind, step, round, subject, resend_id, status, at) VALUES (?, ?, ?, ?, ?, ?, 'sent', ?)",
        contact.id, kind, step, contact.round, email.subject, res.id || null, now,
      );
    } else {
      this.sql.exec(
        "INSERT INTO email_log (contact_id, kind, step, round, subject, status, error, at) VALUES (?, ?, ?, ?, ?, 'failed', ?, ?)",
        contact.id, kind, step, contact.round, email.subject, `${res.kind}: ${String(res.message || "").slice(0, 200)}`, now,
      );
    }
    return res;
  }

  // A sign-up from the guide page. Sends the confirmation email (double opt-in); nothing else is sent until they confirm.
  async subscribe({ email, name, demo, ip, origin, honeypot, perIpHour }) {
    const now = Date.now();
    this.rememberOrigin(origin);
    this.sql.exec("DELETE FROM counters WHERE expires_at <= ?", now);
    const ipHash = await this.ipHash(ip);
    if (!this.bump(`signup:${ipHash}:${Math.floor(now / HOUR)}`, perIpHour, HOUR, now)) return { ok: false, error: "too_many" };
    if (honeypot) return { ok: true }; // a bot filled the hidden field: pretend it worked
    if (this.emailCapacity(now) <= 0) return { ok: false, error: "demo_full" };

    const old = this.first("SELECT * FROM contacts WHERE email = ?", email);
    if (old && SUPPRESSED.includes(old.status)) return { ok: true }; // don't reveal it, don't email it
    const recent = old?.confirm_sent_at && now - old.confirm_sent_at < DAY ? old.confirm_count : 0;
    if (old?.status === "pending" && now - (old.confirm_sent_at || 0) < 2 * 60000) return { ok: true, already: true };
    if (recent >= 3) return { ok: true, already: true };

    let contact;
    if (!old) {
      const id = randomCode(24, TOKEN_ALPHABET);
      let ref;
      do ref = randomCode(10); while (this.first("SELECT 1 FROM contacts WHERE ref = ?", ref));
      this.sql.exec(
        `INSERT INTO contacts (id, ref, email, name, status, demo, source, created_at, updated_at, confirm_sent_at, confirm_count, ip_hash)
         VALUES (?, ?, ?, ?, 'pending', ?, 'guide page', ?, ?, ?, 1, ?)`,
        id, ref, email, name, demo ? 1 : 0, now, now, now, ipHash,
      );
      contact = this.contact(id);
    } else {
      // Signing up again restarts the series once they confirm (with the timing they picked this time).
      this.sql.exec(
        `UPDATE contacts SET name = COALESCE(?, name), status = 'pending', demo = ?, next_at = NULL, updated_at = ?,
         confirm_sent_at = ?, confirm_count = ?, ip_hash = ? WHERE id = ?`,
        name, demo ? 1 : 0, now, now, recent + 1, ipHash, old.id,
      );
      contact = this.contact(old.id);
    }

    const message = this.composeEmail(contact, "confirm");
    const res = await this.deliver({
      contact, kind: "confirm", email: message, idempotencyKey: `confirm-${contact.id}-${now}`, unsubscribe: false,
    });
    if (res.ok) {
      this.emailEvent(contact.id, "signup", { detail: demo ? "demo speed" : "real timing" });
      return { ok: true };
    }
    // Couldn't send: put things back as they were.
    if (!old) {
      this.sql.exec("DELETE FROM contacts WHERE id = ?", contact.id);
      this.sql.exec("DELETE FROM email_log WHERE contact_id = ?", contact.id);
    } else {
      this.sql.exec(
        "UPDATE contacts SET status = ?, demo = ?, next_at = ?, confirm_sent_at = ?, confirm_count = ? WHERE id = ?",
        old.status, old.demo, old.next_at, old.confirm_sent_at, old.confirm_count, old.id,
      );
    }
    const error = res.kind === "test_mode" ? "test_mode" : res.kind === "quota" ? "demo_full" : "send_failed";
    return { ok: false, error };
  }

  // The link in the confirmation email. Starts the series: email 1 goes out within seconds.
  async confirm({ id }) {
    const c = this.contact(id);
    if (!c) return { state: "missing" };
    if (c.status !== "pending") return { state: LIVE.includes(c.status) ? "already" : "inactive", name: c.name, ref: c.ref };
    const now = Date.now();
    this.sql.exec(
      `UPDATE contacts SET status = 'active', confirmed_at = ?, round = round + 1, next_step = 0, next_at = ?,
       sent_count = 0, clicks = 0, hot_at = NULL, attempts = 0, last_error = NULL, ended_at = NULL, updated_at = ? WHERE id = ?`,
      now, now, now, id,
    );
    this.emailEvent(id, "confirmed", { detail: c.demo ? "demo speed" : "real timing" });
    await this.armEmailAlarm();
    return { state: "confirmed", name: c.name, ref: c.ref, demo: c.demo === 1 };
  }

  contactState({ id }) {
    const c = this.contact(id);
    return c ? { exists: true, status: c.status, name: c.name } : { exists: false };
  }

  unsubscribe({ id }) {
    const c = this.contact(id);
    if (!c) return { state: "missing" };
    if (c.status === "unsubscribed" || SUPPRESSED.includes(c.status)) return { state: "already", name: c.name };
    const now = Date.now();
    this.sql.exec(
      "UPDATE contacts SET status = 'unsubscribed', next_at = NULL, ended_at = ?, updated_at = ? WHERE id = ?", now, now, id,
    );
    this.emailEvent(id, "unsubscribed");
    return { state: "done", name: c.name };
  }

  // "Yes, keep me posted" in the last email.
  keep({ id }) {
    const c = this.contact(id);
    if (!c) return { state: "missing" };
    if (c.status === "kept" || c.status === "booked") return { state: "kept", name: c.name };
    if (c.status === "active" || c.status === "completed") {
      const now = Date.now();
      this.sql.exec(
        "UPDATE contacts SET status = 'kept', next_at = NULL, ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ?",
        now, now, id,
      );
      this.emailEvent(id, "keep");
      return { state: "kept", name: c.name };
    }
    return { state: "inactive", name: c.name };
  }

  // A tracked link in an email. Marks the reader as a hot lead when they tap the offer or have clicked 3 links.
  recordClick({ id, step, key, bot }) {
    const c = this.contact(id);
    if (!c) return { found: false };
    if (bot) return { found: true, ref: c.ref };
    const now = Date.now();
    this.sql.exec("UPDATE contacts SET clicks = clicks + 1, last_click_at = ?, updated_at = ? WHERE id = ?", now, now, id);
    this.emailEvent(id, "click", { step, detail: key });
    const fresh = this.contact(id);
    let hot = false;
    if (!fresh.hot_at && ["active", "completed", "kept"].includes(fresh.status) && (LINKS[key]?.hot || fresh.clicks >= 3)) {
      this.sql.exec("UPDATE contacts SET hot_at = ? WHERE id = ?", now, id);
      this.emailEvent(id, "hot", { step, detail: key });
      hot = true;
    }
    return { found: true, ref: fresh.ref, hot, lead: hot ? this.leadInfo(this.contact(id)) : null };
  }

  // A personal email the owner wrote in Telegram.
  async ownerNote({ ref, text, ownerName, messageId }) {
    const c = this.first("SELECT * FROM contacts WHERE ref = ?", ref);
    if (!c) return { ok: false, error: "missing" };
    if (!LIVE.includes(c.status)) return { ok: false, error: c.status, name: c.name, email: c.email };
    if (!emailReady(this.env)) return { ok: false, error: "not_ready", name: c.name, email: c.email };
    if (this.emailCapacity() <= 0) return { ok: false, error: "demo_full", name: c.name, email: c.email };
    const message = this.composeEmail(c, "note", { text, ownerName });
    const res = await this.deliver({
      contact: c, kind: "note", step: NOTE_STEP, email: message, idempotencyKey: `note-${c.id}-${messageId || Date.now()}`,
    });
    if (res.ok || res.kind === "duplicate") {
      this.emailEvent(c.id, "note_sent");
      return { ok: true, name: c.name, email: c.email };
    }
    return { ok: false, error: res.kind, name: c.name, email: c.email };
  }

  // Delivery news from Resend's webhook (delivered, opened, bounced, marked as spam...).
  resendEvent({ type, emailId, eventId }) {
    if (eventId && this.first("SELECT 1 FROM email_events WHERE ext_id = ?", eventId)) return { duplicate: true };
    const log = emailId ? this.first("SELECT * FROM email_log WHERE resend_id = ?", emailId) : null;
    if (!log) return { matched: false };
    const short = String(type || "").replace(/^email\./, "");
    const now = Date.now();
    const newStatus = { delivered: "delivered", delivery_delayed: "delayed", bounced: "bounced", complained: "complained", failed: "failed" }[short];
    if (short === "opened") {
      this.sql.exec("UPDATE email_log SET opened_at = COALESCE(opened_at, ?) WHERE id = ?", now, log.id);
    } else if (newStatus) {
      this.sql.exec("UPDATE email_log SET status = ? WHERE id = ? AND status NOT IN ('bounced', 'complained')", newStatus, log.id);
    }
    if (short === "bounced" || short === "complained") {
      // Never email this address again.
      this.sql.exec(
        `UPDATE contacts SET status = ?, next_at = NULL, ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE id = ? AND status != 'complained'`,
        short, now, now, log.contact_id,
      );
    }
    this.emailEvent(log.contact_id, short, { step: log.step, extId: eventId || null });
    return { matched: true };
  }

  // ----- the scheduler -----

  // Point this object's single alarm at the next email that's due.
  async armEmailAlarm() {
    const row = this.first("SELECT MIN(next_at) AS t FROM contacts WHERE status = 'active' AND next_at IS NOT NULL");
    if (row?.t == null) {
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    const at = Math.max(row.t, Date.now() + 250);
    await this.ctx.storage.setAlarm(at);
    return at;
  }

  async alarm() {
    try {
      await this.runEmailQueue();
    } catch (err) {
      console.error("email queue failed:", err?.stack || err);
    }
    await this.armEmailAlarm();
  }

  async runEmailQueue() {
    if (!emailReady(this.env)) return;
    const due = this.rows(
      "SELECT * FROM contacts WHERE status = 'active' AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?",
      Date.now(), BATCH,
    );
    for (const c of due) {
      if (this.emailCapacity() <= 0) {
        // Today's budget is used up: everything due waits until 9 am Philippine time (01:00 UTC) tomorrow.
        const d = new Date();
        this.postponeDue(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 1, 0, 0));
        return;
      }
      this.sql.exec("UPDATE contacts SET next_at = ? WHERE id = ?", Date.now() + LEASE, c.id);
      const result = await this.sendStep(c);
      if (result.stop) return;
      await sleep(150); // stay well under Resend's requests-per-second limit
    }
  }

  postponeDue(until) {
    this.sql.exec(
      "UPDATE contacts SET next_at = ? WHERE status = 'active' AND next_at IS NOT NULL AND next_at <= ?", until, Date.now(),
    );
  }

  scheduleStep(c, next, now) {
    if (next >= STEP_COUNT) {
      this.sql.exec(
        `UPDATE contacts SET status = CASE WHEN status = 'active' THEN 'completed' ELSE status END, next_step = NULL, next_at = NULL,
         attempts = 0, last_error = NULL, ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE id = ? AND round = ?`,
        now, now, c.id, c.round,
      );
      this.emailEvent(c.id, "completed");
      return;
    }
    const at = dueAt({ confirmedAt: c.confirmed_at, demo: c.demo === 1, step: next, demoSecs: demoSeconds(this.env) });
    this.sql.exec(
      `UPDATE contacts SET next_step = ?, next_at = CASE WHEN status = 'active' THEN ? ELSE NULL END, attempts = 0,
       last_error = NULL, updated_at = ? WHERE id = ? AND round = ?`,
      next, at, now, c.id, c.round,
    );
  }

  retryLater(c, at, error, countAttempt) {
    this.sql.exec(
      `UPDATE contacts SET next_at = CASE WHEN status = 'active' THEN ? ELSE NULL END, attempts = attempts + ?,
       last_error = ?, updated_at = ? WHERE id = ? AND round = ?`,
      at, countAttempt ? 1 : 0, error, Date.now(), c.id, c.round,
    );
  }

  async sendStep(c) {
    const step = c.next_step;
    const now = Date.now();
    if (step == null || step >= STEP_COUNT) {
      this.scheduleStep(c, STEP_COUNT, now);
      return {};
    }
    const message = this.composeEmail(c, "step", { step });
    const res = await this.deliver({
      contact: c, kind: "step", step, email: message, idempotencyKey: `series-${c.id}-r${c.round}-s${step}`,
      tags: [{ name: "email", value: String(step + 1) }, { name: "timing", value: c.demo ? "demo" : "real" }],
    });
    const after = Date.now();
    if (res.ok || res.kind === "duplicate") {
      this.sql.exec(
        "UPDATE contacts SET sent_count = sent_count + 1, last_sent_at = ? WHERE id = ? AND round = ?", after, c.id, c.round,
      );
      this.emailEvent(c.id, "sent", { step });
      this.scheduleStep(c, step + 1, after);
      return {};
    }
    const error = `${res.kind}: ${String(res.message || "").slice(0, 160)}`;
    if (res.kind === "rate") {
      const at = after + Math.max(res.retryAfter || 0, 30) * 1000;
      this.retryLater(c, at, error, false);
      this.postponeDue(at);
      return { stop: true };
    }
    if (res.kind === "quota" || res.kind === "auth" || res.kind === "config") {
      // Needs time (quota) or the owner's attention (key, sending domain): everything waits.
      const at = after + (res.kind === "quota" ? 6 : 1) * HOUR;
      this.retryLater(c, at, error, false);
      this.postponeDue(at);
      return { stop: true };
    }
    if (res.kind === "test_mode" || res.kind === "invalid") {
      this.sql.exec(
        "UPDATE contacts SET status = ?, next_at = NULL, last_error = ?, ended_at = ?, updated_at = ? WHERE id = ? AND round = ?",
        res.kind === "invalid" ? "invalid" : "paused", error, after, after, c.id, c.round,
      );
      return {};
    }
    // Server or network trouble: try again later, and skip this email after a few failures.
    if (c.attempts >= RETRY_DELAYS.length) {
      this.emailEvent(c.id, "skipped", { step, detail: error });
      this.scheduleStep(c, step + 1, after);
    } else {
      this.retryLater(c, after + RETRY_DELAYS[c.attempts], error, true);
    }
    return {};
  }

  // Daily, from the cron trigger: forget sign-ups that never confirmed, and make sure the alarm is set.
  async emailMaintenance() {
    const cutoff = Date.now() - PENDING_TTL;
    const stale = this.rows(
      "SELECT id FROM contacts WHERE status = 'pending' AND confirmed_at IS NULL AND confirm_sent_at < ?", cutoff,
    ).map((r) => r.id);
    for (const id of stale) {
      this.sql.exec("DELETE FROM contacts WHERE id = ?", id);
      this.sql.exec("DELETE FROM email_log WHERE contact_id = ?", id);
      this.sql.exec("DELETE FROM email_events WHERE contact_id = ?", id);
    }
    // Someone who was on the list but didn't confirm a new sign-up: their series simply ends.
    this.sql.exec(
      "UPDATE contacts SET status = 'completed', ended_at = COALESCE(ended_at, ?) WHERE status = 'pending' AND confirmed_at IS NOT NULL AND confirm_sent_at < ?",
      Date.now(), cutoff,
    );
    await this.armEmailAlarm();
    return { purged: stale.length };
  }

  allowAdminLogin({ ip }) {
    const now = Date.now();
    return this.ipHash(ip).then((h) => this.bump(`admin-login:${h}:${Math.floor(now / HOUR)}`, 10, HOUR, now));
  }

  // ----- numbers for Telegram and the dashboard -----

  emailStats({ since, until }) {
    const count = (type) =>
      this.first("SELECT COUNT(*) AS n FROM email_events WHERE type = ? AND at >= ? AND at < ?", type, since, until).n;
    const sent = this.first(
      "SELECT COUNT(*) AS n FROM email_log WHERE status != 'failed' AND kind != 'confirm' AND at >= ? AND at < ?", since, until,
    ).n;
    return {
      signups: count("signup"), confirmed: count("confirmed"), sent, clicks: count("click"), hot: count("hot"),
      booked: count("booked"), unsubscribed: count("unsubscribed"), bounced: count("bounced") + count("complained"),
    };
  }

  emailStatusCounts() {
    return Object.fromEntries(this.rows("SELECT status, COUNT(*) AS n FROM contacts GROUP BY status").map((r) => [r.status, r.n]));
  }

  leads() {
    return {
      byStatus: this.emailStatusCounts(),
      latest: this.rows("SELECT * FROM contacts ORDER BY updated_at DESC LIMIT 8").map((c) => this.leadInfo(c)),
      origin: this.siteOrigin(),
      sentToday: this.emailsSentToday(),
      limit: emailDailyLimit(this.env),
    };
  }

  dashboard() {
    const n = (q, ...a) => this.first(q, ...a)?.n || 0;
    const funnel = STEPS.map((s, i) => ({
      step: i,
      name: s.name,
      subject: s.subject,
      day: REAL_DAYS[i],
      sent: n("SELECT COUNT(*) AS n FROM email_log WHERE kind = 'step' AND step = ? AND status != 'failed'", i),
      clickers: n("SELECT COUNT(DISTINCT contact_id) AS n FROM email_events WHERE type = 'click' AND step = ?", i),
    }));
    return {
      byStatus: this.emailStatusCounts(),
      everConfirmed: n("SELECT COUNT(*) AS n FROM contacts WHERE confirmed_at IS NOT NULL"),
      totals: {
        sent: n("SELECT COUNT(*) AS n FROM email_log WHERE status != 'failed'"),
        failed: n("SELECT COUNT(*) AS n FROM email_log WHERE status = 'failed'"),
        opened: n("SELECT COUNT(*) AS n FROM email_log WHERE opened_at IS NOT NULL"),
        clicks: n("SELECT COUNT(*) AS n FROM email_events WHERE type = 'click'"),
        clickers: n("SELECT COUNT(DISTINCT contact_id) AS n FROM email_events WHERE type = 'click'"),
        hot: n("SELECT COUNT(DISTINCT contact_id) AS n FROM email_events WHERE type = 'hot'"),
        booked: n("SELECT COUNT(DISTINCT contact_id) AS n FROM email_events WHERE type = 'booked'"),
        notes: n("SELECT COUNT(*) AS n FROM email_log WHERE kind = 'note' AND status != 'failed'"),
      },
      funnel,
      upcoming: this.rows(
        "SELECT name, email, demo, next_step, next_at FROM contacts WHERE status = 'active' AND next_at IS NOT NULL ORDER BY next_at LIMIT 10",
      ),
      contacts: this.rows(
        `SELECT name, email, status, demo, sent_count, clicks, hot_at, next_step, next_at, created_at, confirmed_at, last_error
         FROM contacts ORDER BY updated_at DESC LIMIT 200`,
      ),
      activity: this.rows(
        `SELECT e.at, e.type, e.step, e.detail, c.name, c.email FROM email_events e
         LEFT JOIN contacts c ON c.id = e.contact_id ORDER BY e.id DESC LIMIT 15`,
      ),
      lastFailure: this.first("SELECT error, at FROM email_log WHERE status = 'failed' ORDER BY id DESC LIMIT 1"),
      sentToday: this.emailsSentToday(),
      limit: emailDailyLimit(this.env),
      origin: this.siteOrigin(),
    };
  }

  contactsForExport() {
    return this.rows(
      `SELECT name, email, status, demo, sent_count, clicks, created_at, confirmed_at, next_at, source
       FROM contacts ORDER BY created_at`,
    );
  }

  // ---------- local tests only ----------

  mockOutboxPush(entry) {
    this.sql.exec("INSERT INTO mock_outbox (entry) VALUES (?)", JSON.stringify(entry));
  }

  mockOutbox() {
    return this.rows("SELECT entry FROM mock_outbox ORDER BY id").map((r) => JSON.parse(r.entry));
  }

  async mockContact({ email }) {
    const c = this.first("SELECT * FROM contacts WHERE email = ?", email);
    return c ? { ...c, alarm: await this.ctx.storage.getAlarm() } : null;
  }

  // Lets a test run an email maintenance pass as if a week had gone by.
  mockAge({ email, days }) {
    const ms = days * DAY;
    this.sql.exec(
      "UPDATE contacts SET created_at = created_at - ?, confirm_sent_at = confirm_sent_at - ? WHERE email = ?", ms, ms, email,
    );
  }
}

// The guesthouse's memory: one SQLite-backed Durable Object that stores every chat,
// the owner's Telegram link, and the usage counters that keep the demo within budget.
import { DurableObject } from "cloudflare:workers";
import { manilaDay, randomCode, sha256Hex } from "./util.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const ALERT_COOLDOWN = 10 * 60000; // same kind of alert for the same chat at most every 10 minutes
const HISTORY_FOR_AI = 20;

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
    ];
    for (const s of statements) this.sql.exec(s);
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

  async beginTurn({ session, text, ip, limits }) {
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
    return {
      alert,
      conv: this.publicConv(this.conversation(session)),
      guestText: lastGuest?.text || "",
      waiting: status === "waiting_staff",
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

  // ---------- local tests only ----------

  mockOutboxPush(entry) {
    const box = JSON.parse(this.getSetting("mock_outbox") || "[]");
    box.push(entry);
    this.setSetting("mock_outbox", JSON.stringify(box.slice(-50)));
  }

  mockOutbox() {
    return JSON.parse(this.getSetting("mock_outbox") || "[]");
  }
}

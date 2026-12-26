// Small shared helpers.

export const TIME_ZONE = "Asia/Manila";

export function getInn(env) {
  // One Durable Object holds every chat for this guesthouse.
  return env.INN.get(env.INN.idFromName("lunhaw-garden"));
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// The owner's AI helper sometimes answers in Markdown, but Telegram gets HTML. Escape the text,
// then show **bold** as bold, "- " or "* " list lines as "•" bullets, and drop "#" heading marks.
export function ownerHtml(s) {
  return escapeHtml(s)
    .replace(/^[ \t]*[-*][ \t]+/gm, "• ")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "<b>$1</b>");
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true });
const longDayFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric" });

// YYYY-MM-DD in Philippine time.
export const manilaDay = (ms) => dayFmt.format(new Date(ms));
// "11:20 pm"
export const manilaTime = (ms) => timeFmt.format(new Date(ms)).replace("AM", "am").replace("PM", "pm");
// "Thu 14 Jan 2027"
export const manilaLongDay = (ms) => longDayFmt.format(new Date(ms)).replace(/,/g, "");

// Midnight at the start of today, Philippine time, as epoch ms.
export function manilaMidnight(ms) {
  const day = manilaDay(ms);
  return Date.parse(day + "T00:00:00+08:00");
}

// "Fri 15 Jan" from YYYY-MM-DD
export function shortDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || "")) return iso || "";
  const d = new Date(iso + "T12:00:00Z");
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })
    .format(d).replace(/,/g, "");
}

export function randomCode(length, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// HMAC-SHA256 of `message` with a text key, as hex (used for the dashboard login cookie).
export async function hmacHex(keyText, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Pasted secrets often carry a stray space, line break or quote marks. Remove them.
export function cleanSecret(value) {
  return String(value ?? "").trim().replace(/^["'`\u201C\u2018]+|["'`\u201D\u2019]+$/g, "").trim();
}

// Describes a Claude API key without revealing it (shown to the owner only, after the admin password).
export function describeApiKey(raw) {
  const key = cleanSecret(raw);
  const problems = [];
  if (!key.startsWith("sk-ant-")) problems.push("doesn't start with sk-ant-");
  if (/\s/.test(key)) problems.push("has a space or line break inside");
  if (/[^A-Za-z0-9_-]/.test(key)) problems.push("has an unusual character (often a dash changed into a long dash — by a notes app)");
  if (key.length < 90) problems.push("looks too short (part of the key may be missing)");
  const tail = key.length > 8 ? key.slice(-4) : "";
  return { length: key.length, tail, problems };
}

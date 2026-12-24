// Sending email through Resend (https://resend.com). In local tests (MOCK=1) emails are saved instead of sent.
import { cleanSecret, randomCode } from "../util.js";

const API = "https://api.resend.com";
const DEFAULT_FROM = "Lunhaw Garden <onboarding@resend.dev>";
const USER_AGENT = "lunhaw-guesthouse-bot/1.1 (Cloudflare Workers)"; // Resend refuses requests without one

// The saved key, with common paste mistakes fixed: "Bearer " or "RESEND_API_KEY=" in front, spaces,
// line breaks or invisible characters inside, quote marks around it. A real key has none of these.
export function resendKey(raw) {
  return cleanSecret(raw)
    .replace(/^RESEND_API_KEY\s*[=:]\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/[\s\u00A0\u200B-\u200D\u2060\uFEFF]+/g, "")
    .replace(/^["'`\u201C\u2018]+|["'`\u201D\u2019]+$/g, "");
}

// Describes the saved key without revealing it (shown on /setup, after the admin password).
export function describeResendKey(raw) {
  const key = resendKey(raw);
  const problems = [];
  if (/^sk-ant-/.test(key)) problems.push("looks like your Claude key, not a Resend key");
  else if (/^\d{6,}:/.test(key)) problems.push("looks like your Telegram bot token, not a Resend key");
  else if (!key.startsWith("re_")) problems.push("doesn't start with re_");
  if (/[•*…]|\.\.\./.test(key)) problems.push("looks shortened (it has dots or stars), like the preview on Resend's API Keys page");
  else if (/[^A-Za-z0-9_-]/.test(key)) problems.push("has an unusual character (a notes app may have changed it)");
  if (key.length < 25) problems.push("looks too short (part of the key is missing)");
  return { length: key.length, start: key.slice(0, 7), end: key.length > 14 ? key.slice(-4) : "", problems };
}

export const emailReady = (env) => env.MOCK === "1" || Boolean(resendKey(env.RESEND_API_KEY));
export const fromAddress = (env) => cleanSecret(env.EMAIL_FROM) || DEFAULT_FROM;
// Without your own domain, Resend only delivers to the address of your Resend account.
export const isTestMode = (env) => /@resend\.dev>?$/i.test(fromAddress(env));
export const emailDailyLimit = (env) => Number(env.EMAIL_DAILY_LIMIT) || 90;

// Sorts Resend's answer into what the scheduler should do next.
function classify(status, data) {
  const name = String(data?.name || "");
  const message = String(data?.message || `HTTP ${status}`);
  if (status === 403 && /testing emails|own email address/i.test(message)) return "test_mode";
  if (status === 401 || /api_key/.test(name) || (status === 403 && /api key/i.test(message))) return "auth";
  if (status === 403) return "config"; // e.g. the From domain isn't verified yet
  if (status === 409) return /concurrent/.test(name) ? "rate" : "duplicate";
  if (/idempoten/.test(name)) return "config";
  if (status === 429) return /quota/.test(name) ? "quota" : "rate";
  if (status === 422 || status === 400) return /\bfrom\b|`from`/i.test(message) ? "config" : "invalid";
  return "server";
}

// email: { to, subject, html, text, headers, tags, idempotencyKey }. sink(entry) records mock emails.
export async function sendEmail(env, email, sink) {
  const payload = {
    from: fromAddress(env),
    to: [email.to],
    subject: email.subject,
    html: email.html,
    text: email.text,
  };
  const replyTo = cleanSecret(env.EMAIL_REPLY_TO);
  if (replyTo) payload.reply_to = replyTo;
  if (email.headers && Object.keys(email.headers).length) payload.headers = email.headers;
  if (email.tags?.length) payload.tags = email.tags;

  if (env.MOCK === "1") {
    // Addresses starting with "testmode" or "ratelimit" act out Resend's errors in tests.
    if (/^testmode/i.test(email.to)) {
      return { ok: false, kind: "test_mode", status: 403, message: "You can only send testing emails to your own email address (owner@example.com)." };
    }
    if (/^ratelimit/i.test(email.to)) return { ok: false, kind: "rate", status: 429, message: "Too many requests", retryAfter: 1 };
    const id = "mock_" + randomCode(16, "abcdef0123456789");
    const links = [...email.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    await sink?.({
      method: "resend.emails", id, to: email.to, from: payload.from, subject: email.subject, headers: payload.headers || {},
      tags: payload.tags || [], idempotencyKey: email.idempotencyKey || null, links, text: email.text.slice(0, 4000),
    });
    return { ok: true, id };
  }

  const key = resendKey(env.RESEND_API_KEY);
  if (!key) return { ok: false, kind: "auth", status: 0, message: "RESEND_API_KEY is not set" };
  try {
    const res = await fetch(`${API}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        ...(email.idempotencyKey ? { "idempotency-key": email.idempotencyKey.slice(0, 256) } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.id) return { ok: true, id: data.id };
    const kind = classify(res.status, data);
    const retryAfter = Number(res.headers.get("retry-after")) || 0;
    console.error(`Resend ${res.status} ${data?.name || ""}: ${String(data?.message || "").slice(0, 200)}`);
    return { ok: false, kind, status: res.status, message: String(data?.message || `HTTP ${res.status}`), retryAfter };
  } catch (err) {
    console.error("Resend request failed:", err.message);
    return { ok: false, kind: "server", status: 0, message: err.message };
  }
}

// For the setup page: does the key work? A sending-only key is refused on /domains with "restricted_api_key", which still proves it's valid.
export async function checkResendKey(env) {
  if (env.MOCK === "1") {
    // Acts like Resend in tests: a key with obvious problems is refused the way Resend refuses it.
    return describeResendKey(env.RESEND_API_KEY).problems.length
      ? { ok: false, message: "400 validation_error API key is invalid" }
      : { ok: true, note: "mock" };
  }
  const key = resendKey(env.RESEND_API_KEY);
  if (!key) return { ok: false, message: "RESEND_API_KEY is not set" };
  try {
    const res = await fetch(`${API}/domains`, { headers: { authorization: `Bearer ${key}`, "user-agent": USER_AGENT } });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, note: "full access (a key with Sending access only is safer)" };
    if (data?.name === "restricted_api_key") return { ok: true, note: "sending access" };
    return { ok: false, message: `${res.status} ${data?.name || ""} ${String(data?.message || "").slice(0, 160)}`.trim() };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

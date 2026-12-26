// Calls to the Claude API (Messages API). In local tests, MOCK=1 swaps in canned answers.
import { GUEST_RULES, RESPOND_TOOL, TRANSLATE_RULES, OWNER_RULES } from "./prompts.js";
import { mockClaude } from "./mock.js";
import { cleanSecret } from "./util.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const TIMEOUT_MS = 25000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function callClaude(env, body) {
  if (env.MOCK === "1") return mockClaude(body);
  const apiKey = cleanSecret(env.ANTHROPIC_API_KEY);
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.ok) return await res.json();
      const detail = (await res.text()).slice(0, 300);
      lastError = new Error(`Claude API ${res.status}: ${detail}`);
      // Retry once on overload, rate limit or server errors. Other errors (bad key, no credit) won't fix themselves.
      if (!(res.status === 429 || res.status === 529 || res.status >= 500)) break;
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
    await sleep(1200);
  }
  throw lastError;
}

// Turn stored chat messages into the alternating user/assistant list the API expects.
function toApiMessages(history) {
  const out = [];
  for (const m of history) {
    const role = m.role === "guest" ? "user" : "assistant";
    const text = m.role === "staff" ? `[Message from the guesthouse team] ${m.text}` : m.text;
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += "\n\n" + text;
    else out.push({ role, content: text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

const str = (v, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// The chat window shows plain text, so drop any markdown the model adds anyway.
const plain = (s) =>
  s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/^\s*[-*]\s+/gm, "• ");

function cleanBooking(b) {
  if (!b || typeof b !== "object") return {};
  const out = {};
  for (const key of ["guest_name", "check_in", "check_out", "room", "guests", "arrival", "contact", "requests"]) {
    const v = str(b[key], 200);
    if (v) out[key] = v;
  }
  return out;
}

export async function guestTurn(env, { history, knowledge, now }) {
  const nowText = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Manila", weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  }).format(new Date(now));
  const data = await callClaude(env, {
    model: env.MODEL || "claude-haiku-5-5",
    max_tokens: 1200,
    system: [
      { type: "text", text: GUEST_RULES },
      // Everything up to here stays the same between calls, so the API can cache it (cheaper and faster).
      { type: "text", text: "GUEST INFORMATION SHEET (your only source of facts)\n\n" + knowledge, cache_control: { type: "ephemeral" } },
      { type: "text", text: `Today in Panglao it is ${nowText} (Philippine time).` },
    ],
    tools: [RESPOND_TOOL],
    tool_choice: { type: "tool", name: "respond" },
    messages: toApiMessages(history),
  });
  const call = (data.content || []).find((b) => b.type === "tool_use" && b.name === "respond");
  if (!call) throw new Error("Claude did not call the respond tool");
  const r = call.input || {};
  const reply = plain(str(r.reply));
  if (!reply) throw new Error("Empty reply from Claude");
  return {
    reply,
    language: str(r.language, 40) || "English",
    guest_message_en: str(r.guest_message_en) || "",
    reply_en: str(r.reply_en) || reply,
    topic: str(r.topic, 40) || "other",
    intent: str(r.intent, 30) || "question",
    answered_from_sheet: r.answered_from_sheet !== false,
    booking: cleanBooking(r.booking),
    booking_ready: r.booking_ready === true,
    usage: data.usage || null,
  };
}

// Chinese characters in a translation into Korean, Thai, Spanish… mean the model slipped into another language.
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const USES_HAN = /chinese|mandarin|cantonese|japanese/i;

export async function translateForGuest(env, text, language) {
  if (!language || /^english$/i.test(language)) return text;
  const hanAllowed = USES_HAN.test(language) || HAN.test(text);
  let out = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await callClaude(env, {
      model: env.MODEL || "claude-haiku-5-5",
      max_tokens: 2000, // Haiku 5.5 may think first, and thinking counts toward max_tokens
      system: TRANSLATE_RULES(language) + (attempt ? ` Your last try had Chinese characters in it. Use only ${language}.` : ""),
      messages: [{ role: "user", content: text }],
    });
    out = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (!out || hanAllowed || !HAN.test(out)) break; // otherwise try once more
  }
  return out || text;
}

export async function answerOwner(env, question, records, knowledge) {
  const data = await callClaude(env, {
    model: env.MODEL || "claude-haiku-5-5",
    max_tokens: 2500, // room for thinking plus the answer
    system: [
      { type: "text", text: OWNER_RULES },
      // The rules and the info sheet stay the same between questions, so the API can cache them.
      { type: "text", text: "INFO SHEET (what Lunhaw Garden offers)\n\n" + (knowledge || "(not available)"), cache_control: { type: "ephemeral" } },
      { type: "text", text: "CHAT RECORDS from the last 7 days (newest first)\n\n" + (records || "(no guest chats in the last 7 days)") },
    ],
    messages: [{ role: "user", content: question }],
  });
  return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

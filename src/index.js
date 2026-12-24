// Lunhaw Garden Guesthouse: AI guest assistant and email follow-up (demo) on Cloudflare Workers.
// Guests chat on the website; the owner gets alerts, replies and a daily summary on Telegram.
// Readers of the free Bohol guide get 6 follow-up emails through Resend (src/email/).
import KNOWLEDGE from "./knowledge.md";
import { Inn } from "./inn.js";
import { guestTurn, callClaude } from "./claude.js";
import { tg } from "./telegram.js";
import { sendAlert, handleTelegramUpdate, sendSummary } from "./owner.js";
import { getInn, json, escapeHtml, sha256Hex, safeEqual, cleanSecret, describeApiKey } from "./util.js";
import { page } from "./pages.js";
import { handleEmailRoutes } from "./email/routes.js";
import { checkResendKey, fromAddress, isTestMode, describeResendKey, resendKey } from "./email/resend.js";

export { Inn };

const SESSION_RE = /^[A-Za-z0-9_-]{16,64}$/;
const LEAD_RE = /^[A-Za-z0-9]{10}$/;
const MAX_MESSAGE = 600;

const LIMIT_REPLIES = {
  chat: "This demo chat has reached its message limit. Tap “New chat” to start again.",
  ip: "You're sending messages very fast. Please wait a few minutes and try again.",
  day: "The demo assistant has reached its limit for today. Please come back tomorrow!",
};
const FAILED_REPLY =
  "Sorry, I'm having trouble answering right now. I've passed your message to our team, and they'll reply here soon.";

function limits(env) {
  return {
    perDay: Number(env.DAILY_AI_LIMIT) || 400,
    perIpHour: Number(env.IP_HOURLY_LIMIT) || 30,
    perChat: Number(env.CHAT_MESSAGE_LIMIT) || 40,
  };
}

async function webhookSecret(env) {
  return (await sha256Hex("telegram-webhook:" + cleanSecret(env.ADMIN_KEY))).slice(0, 48);
}

// ---------- guest chat API ----------

async function handleChat(request, env, ctx) {
  const body = await request.json().catch(() => null);
  const session = String(body?.session || "");
  const text = String(body?.text || "").replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE);
  if (!SESSION_RE.test(session) || !text) return json({ error: "bad_request" }, 400);
  const lead = LEAD_RE.test(String(body?.lead || "")) ? body.lead : null; // set when the guest came from one of our emails

  const inn = getInn(env);
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const start = await inn.beginTurn({ session, text, ip, limits: limits(env), lead });
  if (!start.ok) return json({ reply: LIMIT_REPLIES[start.reason], limited: start.reason, waiting: start.waiting });

  let result;
  let failure = null;
  try {
    result = await guestTurn(env, { history: start.history, knowledge: KNOWLEDGE, now: start.now });
    if (result.usage) console.log("usage", JSON.stringify(result.usage));
  } catch (err) {
    failure = String(err?.message || err);
    console.error("guestTurn failed:", failure);
    result = {
      reply: FAILED_REPLY, reply_en: FAILED_REPLY, language: start.conv.language || "English",
      guest_message_en: text, topic: "other", intent: "question", answered_from_sheet: false,
      booking: {}, booking_ready: false,
    };
  }
  const fin = await inn.finishTurn({ session, result, failed: Boolean(failure) });
  if (fin.alert) ctx.waitUntil(sendAlert(env, fin, result, failure).catch((e) => console.error("alert failed:", e.message)));
  return json({ reply: result.reply, waiting: fin.waiting });
}

async function handleHistory(url, env) {
  const session = url.searchParams.get("session") || "";
  if (!SESSION_RE.test(session)) return json({ messages: [], waiting: false });
  return json(await getInn(env).history({ session }));
}

async function handleUpdates(url, env) {
  const session = url.searchParams.get("session") || "";
  if (!SESSION_RE.test(session)) return json({ messages: [], waiting: false });
  return json(await getInn(env).updates({ session, after: Number(url.searchParams.get("after")) || 0 }));
}

// ---------- Telegram webhook ----------

async function handleTelegram(request, env, ctx) {
  if (!cleanSecret(env.ADMIN_KEY)) return new Response("not configured", { status: 503 });
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!safeEqual(given, await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  const update = await request.json().catch(() => null);
  if (update) {
    ctx.waitUntil(handleTelegramUpdate(env, update).catch((e) => console.error("telegram update failed:", e.message)));
  }
  return new Response("ok");
}

// ---------- one-time setup page ----------

const SECRET_NAMES = ["ANTHROPIC_API_KEY", "TELEGRAM_BOT_TOKEN", "ADMIN_KEY"];
const OPTIONAL_SECRETS = [
  ["RESEND_API_KEY", "for the email guide"],
  ["RESEND_WEBHOOK_SECRET", "delivery and bounce reports"],
];

// Shows only whether each secret exists, never its value.
function secretList(env) {
  const row = (n, note) => {
    const mark = cleanSecret(env[n])
      ? '<span class="ok">✓ set</span>'
      : note ? '<span class="muted">– not set</span>' : '<span class="bad">✗ missing</span>';
    return `<li>${mark} <code>${n}</code>${note ? ` <small>(optional, ${note})</small>` : ""}</li>`;
  };
  return `<div class="card"><b>Secrets this site can see</b><ol>${SECRET_NAMES.map((n) => row(n)).join("")}${OPTIONAL_SECRETS.map(([n, note]) => row(n, note)).join("")}</ol>
<small>Names must match exactly. Add missing ones in Cloudflare: your Worker → Settings → Variables and Secrets (type: Secret), then Deploy.</small></div>`;
}

const setupForm = (env) => `<h1>Lunhaw Garden assistant · setup</h1>
<p class="sub">For the owner only. This checks your keys, connects Telegram and links your Telegram account.</p>
${secretList(env)}
<form method="post" class="card"><label for="k"><b>Admin password</b> (the ADMIN_KEY secret you saved in Cloudflare)</label>
<input id="k" name="key" type="password" autocomplete="current-password" required>
<button type="submit">Run setup</button></form>`;

async function handleSetup(request, env, origin) {
  if (request.method !== "POST") return page("Setup", setupForm(env));
  if (!cleanSecret(env.ADMIN_KEY)) {
    return page("Setup", `<h1>Almost there</h1><p>This site can't see an <code>ADMIN_KEY</code> secret yet.</p>${secretList(env)}`, 503);
  }
  const form = await request.formData().catch(() => null);
  if (!safeEqual(cleanSecret(form?.get("key")), cleanSecret(env.ADMIN_KEY))) {
    return page("Setup", setupForm(env) + `<p class="bad">That password doesn't match ADMIN_KEY. Try again.</p>`, 403);
  }

  const checks = [];
  // 1. Claude API key
  if (!env.ANTHROPIC_API_KEY && env.MOCK !== "1") {
    checks.push(`<span class="bad">✗</span> Claude: add the <code>ANTHROPIC_API_KEY</code> secret.`);
  } else {
    try {
      await callClaude(env, {
        model: env.MODEL || "claude-haiku-5-5", max_tokens: 5,
        messages: [{ role: "user", content: "Reply with OK." }],
      });
      checks.push(`<span class="ok">✓</span> Claude API key works (model <code>${escapeHtml(env.MODEL || "claude-haiku-5-5")}</code>).`);
    } catch (err) {
      const k = describeApiKey(env.ANTHROPIC_API_KEY);
      const look = k.problems.length
        ? `<br><small>Your saved key ${escapeHtml(k.problems.join("; "))}. Copy it again with the Console's Copy button and paste it straight into Cloudflare.</small>`
        : `<br><small>Your saved key looks complete (${k.length} characters, ends with …${escapeHtml(k.tail)}). In the Claude Console key list, check a key ending in ${escapeHtml(k.tail)} exists and is active.</small>`;
      checks.push(`<span class="bad">✗</span> Claude API: ${escapeHtml(String(err.message).slice(0, 220))}${look}`);
    }
  }
  // 2. Telegram bot + webhook
  let botName = null;
  if (!env.TELEGRAM_BOT_TOKEN && env.MOCK !== "1") {
    checks.push(`<span class="bad">✗</span> Telegram: add the <code>TELEGRAM_BOT_TOKEN</code> secret.`);
  } else {
    const me = await tg(env, "getMe", {});
    if (!me.ok) {
      checks.push(`<span class="bad">✗</span> Telegram token: ${escapeHtml(me.description || "not accepted")}`);
    } else {
      botName = me.result.username;
      const hook = await tg(env, "setWebhook", {
        url: origin + "/tg",
        secret_token: await webhookSecret(env),
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      checks.push(hook.ok
        ? `<span class="ok">✓</span> Telegram bot <b>@${escapeHtml(botName)}</b> is connected to this site.`
        : `<span class="bad">✗</span> Telegram webhook: ${escapeHtml(hook.description || "failed")}`);
    }
  }
  // 3. Email guide (optional)
  if (!resendKey(env.RESEND_API_KEY) && env.MOCK !== "1") {
    checks.push(`<span class="muted">–</span> Email guide: off. Add the <code>RESEND_API_KEY</code> secret to switch it on.`);
  } else {
    const r = await checkResendKey(env);
    const from = escapeHtml(fromAddress(env));
    if (r.ok) {
      checks.push(`<span class="ok">✓</span> Resend key works (${escapeHtml(r.note)}). Sending from <code>${from}</code>.` +
        (isTestMode(env) ? `<br><small>Test mode: until you add your own domain in Resend, emails only reach your Resend account address.</small>` : ""));
    } else {
      const k = describeResendKey(env.RESEND_API_KEY);
      const saved = `The key this site has starts with <code>${escapeHtml(k.start)}</code>` +
        (k.end ? ` and ends with <code>${escapeHtml(k.end)}</code>` : "") + ` (${k.length} characters).`;
      const advice = k.problems.length
        ? `It ${escapeHtml(k.problems.join("; "))}.`
        : `It looks complete, so Resend doesn't know it: it may have been deleted, or it's a key you replaced.`;
      checks.push(`<span class="bad">✗</span> Resend: ${escapeHtml(r.message)}<br><small>${saved} ${advice}<br>
Resend shows a new key in full only once, in the box that opens right after you create it. Copy it from that box (the API Keys list only shows part of each key), paste it into <code>RESEND_API_KEY</code> in the top Variables and Secrets section, then press Deploy.</small>`);
    }
  }
  // 4. Owner link
  const inn = getInn(env);
  const owner = await inn.owner();
  let linkHtml = "";
  if (botName) {
    const token = await inn.createLinkToken();
    const link = `https://t.me/${encodeURIComponent(botName)}?start=${token}`;
    linkHtml = `<div class="card"><b>${owner ? "Linked to " + escapeHtml(owner.name || "your Telegram") + ". To link a different Telegram account:" : "Last step: link your Telegram"}</b>
<p>Open this on the phone or computer where you use Telegram, then tap <b>Start</b>. The link works once, for 30 minutes.</p>
<a class="btn" href="${escapeHtml(link)}">Open Telegram and link</a></div>`;
  }
  return page("Setup", `<h1>Setup results</h1><p class="sub">Run this again any time; it's safe.</p>
<div class="card"><ol>${checks.map((c) => `<li>${c}</li>`).join("")}</ol></div>${linkHtml}
<p><small>After linking, chat on the <a href="/">guest page</a>. Alerts arrive in Telegram. The email guide's sign-up page is <a href="/guide">/guide</a>, and its dashboard is <a href="/admin">/admin</a>.</small></p>`);
}

// ---------- entry points ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/chat" && request.method === "POST") return await handleChat(request, env, ctx);
      if (url.pathname === "/api/history") return await handleHistory(url, env);
      if (url.pathname === "/api/updates") return await handleUpdates(url, env);
      if (url.pathname === "/tg" && request.method === "POST") return await handleTelegram(request, env, ctx);
      if (url.pathname === "/setup") return await handleSetup(request, env, url.origin);
      if (url.pathname === "/health") return json({ ok: true });
      const emailResponse = await handleEmailRoutes(request, env, ctx, url);
      if (emailResponse) return emailResponse;
      if (env.MOCK === "1" && url.pathname.startsWith("/__mock/")) return await handleMock(url, env);
    } catch (err) {
      console.error("request failed:", err?.stack || err);
      return json({ error: "server_error" }, 500);
    }
    return env.ASSETS.fetch(request);
  },

  // Cron trigger (wrangler.jsonc): 13:00 UTC = 9 pm in the Philippines.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendSummary(env, "daily").catch((e) => console.error("summary failed:", e.message)));
    ctx.waitUntil(getInn(env).emailMaintenance().catch((e) => console.error("email maintenance failed:", e.message)));
  },
};

// Local tests only (MOCK=1).
async function handleMock(url, env) {
  const inn = getInn(env);
  const q = (k) => url.searchParams.get(k) || "";
  if (url.pathname === "/__mock/outbox") return json(await inn.mockOutbox());
  if (url.pathname === "/__mock/summary") {
    await sendSummary(env, q("mode") || "today");
    return json({ ok: true });
  }
  if (url.pathname === "/__mock/contact") return json(await inn.mockContact({ email: q("email") }));
  if (url.pathname === "/__mock/age") {
    await inn.mockAge({ email: q("email"), days: Number(q("days")) || 8 });
    return json({ ok: true });
  }
  if (url.pathname === "/__mock/maintenance") return json(await inn.emailMaintenance());
  return json({ error: "unknown mock route" }, 404);
}

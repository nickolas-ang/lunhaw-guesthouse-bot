// Lunhaw Garden Guesthouse: AI guest assistant (demo) on Cloudflare Workers.
// Guests chat on the website; the owner gets alerts, replies and a daily summary on Telegram.
import KNOWLEDGE from "./knowledge.md";
import { Inn } from "./inn.js";
import { guestTurn, callClaude } from "./claude.js";
import { tg } from "./telegram.js";
import { sendAlert, handleTelegramUpdate, sendSummary } from "./owner.js";
import { getInn, json, escapeHtml, sha256Hex, safeEqual, cleanSecret, describeApiKey } from "./util.js";

export { Inn };

const SESSION_RE = /^[A-Za-z0-9_-]{16,64}$/;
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

  const inn = getInn(env);
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const start = await inn.beginTurn({ session, text, ip, limits: limits(env) });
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

function page(title, bodyHtml, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><meta name="robots" content="noindex">
<style>
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#FBF7EF;color:#1E2A25}
main{max-width:560px;margin:0 auto;padding:40px 20px}
h1{font-size:22px;margin:0 0 6px;color:#1F5E4B}
p.sub{margin:0 0 24px;color:#56645E}
ol{padding-left:20px} li{margin:10px 0}
.ok{color:#1F7A4D;font-weight:600}.bad{color:#B3261E;font-weight:600}
.card{background:#fff;border:1px solid #E3DED3;border-radius:14px;padding:18px 20px;margin:16px 0}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #C9D3CE;border-radius:10px;font:inherit}
button,.btn{display:inline-block;margin-top:12px;background:#1F5E4B;color:#fff;border:0;border-radius:10px;padding:11px 18px;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
code{background:#EEF3F0;padding:1px 5px;border-radius:5px}
small{color:#56645E}
</style></head><body><main>${bodyHtml}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const SECRET_NAMES = ["ANTHROPIC_API_KEY", "TELEGRAM_BOT_TOKEN", "ADMIN_KEY"];

// Shows only whether each secret exists, never its value.
function secretList(env) {
  return `<div class="card"><b>Secrets this site can see</b><ol>${SECRET_NAMES.map((n) =>
    `<li>${cleanSecret(env[n]) ? '<span class="ok">✓ set</span>' : '<span class="bad">✗ missing</span>'} <code>${n}</code></li>`).join("")}</ol>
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
  // 3. Owner link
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
<p><small>After linking, chat on the <a href="/">guest page</a>. Alerts arrive in Telegram.</small></p>`);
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
      if (env.MOCK === "1" && url.pathname === "/__mock/outbox") return json(await getInn(env).mockOutbox());
      if (env.MOCK === "1" && url.pathname === "/__mock/summary") {
        await sendSummary(env, url.searchParams.get("mode") || "today");
        return json({ ok: true });
      }
    } catch (err) {
      console.error("request failed:", err?.stack || err);
      return json({ error: "server_error" }, 500);
    }
    return env.ASSETS.fetch(request);
  },

  // Cron trigger (wrangler.jsonc): 13:00 UTC = 9 pm in the Philippines.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendSummary(env, "daily").catch((e) => console.error("summary failed:", e.message)));
  },
};

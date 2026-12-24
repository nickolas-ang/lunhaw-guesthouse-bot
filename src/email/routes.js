// Web routes for the email guide: sign-up, confirm, unsubscribe, "keep me posted", tracked links and Resend's webhook.
import { getInn, json, escapeHtml, cleanSecret } from "../util.js";
import { page } from "../pages.js";
import { emailReady, isTestMode } from "./resend.js";
import { linkTarget, LINKS, demoSeconds, STEP_COUNT } from "./sequence.js";
import { verifySvix } from "./webhook.js";
import { handleAdmin } from "./dashboard.js";
import { sendHotLeadAlert } from "../owner.js";

const TOKEN_RE = "([A-Za-z0-9]{24})";
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const BOT_RE = /bot|crawl|spider|preview|scanner|safelinks|proofpoint|mimecast|barracuda|headless/i;

export const SIGNUP_MESSAGES = {
  sent: "We've sent you a link to confirm your email. Tap it and your guide arrives within a minute.",
  already: "We've already sent you a confirmation link. Check your inbox, and your spam folder too.",
  not_ready: "Email sign-up isn't switched on yet. Please try again later.",
  bad_request: "Something went wrong. Please try again.",
  bad_email: "Please check your email address.",
  consent: "Please tick the box so we can send you the guide.",
  too_many: "Too many sign-ups from this connection. Please try again in an hour.",
  demo_full: "This demo has sent all the emails it's allowed today. Please try again tomorrow.",
  test_mode: "This demo is in test mode, so for now it can only send emails to its owner. Please check back soon.",
  send_failed: "We couldn't send the email just now. Please try again in a few minutes.",
};

const demoMinutes = (env) => Math.max(1, Math.round(demoSeconds(env)[STEP_COUNT - 1] / 60));
const minutesText = (n) => `${n} minute${n === 1 ? "" : "s"}`;

export function emailStatus(env) {
  return { ready: emailReady(env), testMode: isTestMode(env), demoMinutes: demoMinutes(env) };
}

function cleanName(raw) {
  const name = String(raw || "").replace(/[\u0000-\u001f<>"\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return name || null;
}

async function handleSubscribe(request, env, url) {
  if (!emailReady(env)) return json({ ok: false, error: "not_ready", message: SIGNUP_MESSAGES.not_ready }, 503);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ ok: false, error: "bad_request", message: SIGNUP_MESSAGES.bad_request }, 400);
  const email = String(body.email || "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return json({ ok: false, error: "bad_email", message: SIGNUP_MESSAGES.bad_email }, 400);
  }
  if (body.consent !== true) return json({ ok: false, error: "consent", message: SIGNUP_MESSAGES.consent }, 400);
  const out = await getInn(env).subscribe({
    email,
    name: cleanName(body.name),
    demo: body.speed !== "real",
    ip: request.headers.get("CF-Connecting-IP") || "local",
    origin: url.origin,
    honeypot: Boolean(String(body.website || "").trim()),
    perIpHour: Number(env.SIGNUP_HOURLY_LIMIT) || 5,
  });
  if (out.ok) return json({ ok: true, message: out.already ? SIGNUP_MESSAGES.already : SIGNUP_MESSAGES.sent });
  const status = { too_many: 429, demo_full: 429, test_mode: 403, send_failed: 502 }[out.error] || 400;
  return json({ ok: false, error: out.error, message: SIGNUP_MESSAGES[out.error] || SIGNUP_MESSAGES.send_failed }, status);
}

const DEMO_NOTE = `<p class="note">Lunhaw Garden is a made-up guesthouse. These emails demo an automated email follow-up built by Rattanak.</p>`;
const guestPage = (title, body, status = 200) => page(title, body + DEMO_NOTE, status, { brand: true });

async function handleConfirm(env, id) {
  const out = await getInn(env).confirm({ id });
  const hello = out.name ? `, ${escapeHtml(out.name)}` : "";
  const guide = out.ref ? `/bohol-3-days?lead=${encodeURIComponent(out.ref)}` : "/bohol-3-days";
  if (out.state === "confirmed") {
    const next = out.demo
      ? `Demo speed is on, so the other ${STEP_COUNT - 1} emails arrive over the next ${minutesText(demoMinutes(env))}. In real use they come on day 2, 7, 30, 90 and 180.`
      : `Over the next six months we'll send ${STEP_COUNT - 1} more short emails with local tips. Every one has a one-tap unsubscribe link.`;
    return guestPage("You're in!", `<h1>You're in${hello}!</h1>
<p class="sub">Your guide is on its way and should reach your inbox within a minute.</p>
<a class="btn" href="${guide}">Open the guide now</a>
<p class="muted" style="margin-top:22px">${escapeHtml(next)}</p>`);
  }
  if (out.state === "already") {
    return guestPage("Already confirmed", `<h1>You're already confirmed${hello}</h1>
<p class="sub">Your guide is in your inbox. You can also open it here.</p><a class="btn" href="${guide}">Open the guide</a>`);
  }
  if (out.state === "inactive") {
    return guestPage("Link already used", `<h1>This link was already used</h1>
<p class="sub">To get our emails again, sign up on the guide page.</p><a class="btn" href="/guide">Go to the guide page</a>`);
  }
  return guestPage("Link expired", `<h1>This link has expired</h1>
<p class="sub">Sign-up links work for 7 days. Sign up again and we'll send a new one.</p><a class="btn" href="/guide">Sign up again</a>`, 404);
}

async function handleUnsubscribe(request, env, id) {
  const inn = getInn(env);
  if (request.method === "POST") {
    const body = await request.text().catch(() => "");
    const out = await inn.unsubscribe({ id });
    // Gmail, Apple Mail and others send "List-Unsubscribe=One-Click" here (RFC 8058) and only need a 200.
    if (/List-Unsubscribe=One-Click/i.test(body)) return new Response("Unsubscribed", { headers: { "cache-control": "no-store" } });
    if (out.state === "missing") {
      return guestPage("Link not valid", `<h1>This link isn't valid any more</h1><p class="sub">You won't get emails from us through it.</p>`, 404);
    }
    return guestPage("Unsubscribed", `<h1>You're unsubscribed</h1>
<p class="sub">You won't get any more emails from Lunhaw Garden. Sorry to see you go!</p>
<p class="muted">Changed your mind? <a href="/guide">Sign up again</a>.</p>`);
  }
  // A plain visit only asks, so link scanners in email apps can't unsubscribe people by accident.
  const state = await inn.contactState({ id });
  if (!state.exists) {
    return guestPage("Link not valid", `<h1>This link isn't valid any more</h1><p class="sub">You won't get emails from us through it.</p>`, 404);
  }
  if (["unsubscribed", "bounced", "complained", "invalid"].includes(state.status)) {
    return guestPage("Unsubscribed", `<h1>You're unsubscribed</h1><p class="sub">You won't get any more emails from Lunhaw Garden.</p>`);
  }
  return guestPage("Unsubscribe", `<h1>Stop emails from Lunhaw Garden?</h1>
<p class="sub">We'll stop sending you emails straight away.</p>
<form method="post"><button type="submit">Yes, unsubscribe me</button></form>`);
}

async function handleKeep(env, id) {
  const out = await getInn(env).keep({ id });
  const hello = out.name ? `, ${escapeHtml(out.name)}` : "";
  if (out.state === "kept") {
    return guestPage("Thank you!", `<h1>Thank you${hello}!</h1>
<p class="sub">You're staying on our list. We'll write a few times a year with offers and island news.</p>
<a class="btn" href="/">Chat with us</a>`);
  }
  if (out.state === "inactive") {
    return guestPage("Not on the list", `<h1>You're not on our list right now</h1>
<p class="sub">To get our emails again, sign up on the guide page.</p><a class="btn" href="/guide">Sign up again</a>`);
  }
  return guestPage("Link not valid", `<h1>This link isn't valid any more</h1><a class="btn" href="/guide">Go to the guide page</a>`, 404);
}

async function handleClick(request, env, ctx, url, id, step, key) {
  const known = Boolean(LINKS[key]);
  const bot = request.method !== "GET" || BOT_RE.test(request.headers.get("user-agent") || "");
  let out = { found: false };
  if (known) {
    try {
      out = await getInn(env).recordClick({ id, step, key, bot });
    } catch (err) {
      console.error("click tracking failed:", err.message); // the guest still gets where they wanted to go
    }
  }
  if (out.hot && out.lead) {
    ctx.waitUntil(sendHotLeadAlert(env, out.lead, key, step).catch((e) => console.error("hot lead alert failed:", e.message)));
  }
  const target = new URL(linkTarget(key, out.found ? out.ref : null), url.origin).toString();
  return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

async function handleResendWebhook(request, env) {
  const secret = cleanSecret(env.RESEND_WEBHOOK_SECRET);
  if (!secret) return new Response("webhook not configured", { status: 404 });
  const body = await request.text();
  const h = (name) => request.headers.get(name) || "";
  const valid = await verifySvix(secret, { id: h("svix-id"), timestamp: h("svix-timestamp"), signature: h("svix-signature") }, body);
  if (!valid) return new Response("invalid signature", { status: 401 });
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  await getInn(env).resendEvent({ type: event?.type, emailId: event?.data?.email_id, eventId: h("svix-id") });
  return new Response("ok");
}

// Returns a Response for email routes, or null for everything else.
export async function handleEmailRoutes(request, env, ctx, url) {
  const p = url.pathname;
  if (p === "/api/email/status") return json(emailStatus(env));
  if (p === "/api/subscribe" && request.method === "POST") return handleSubscribe(request, env, url);
  let m;
  if ((m = p.match(new RegExp(`^/c/${TOKEN_RE}$`)))) return handleConfirm(env, m[1]);
  if ((m = p.match(new RegExp(`^/u/${TOKEN_RE}$`)))) return handleUnsubscribe(request, env, m[1]);
  if ((m = p.match(new RegExp(`^/k/${TOKEN_RE}$`)))) return handleKeep(env, m[1]);
  if ((m = p.match(new RegExp(`^/r/${TOKEN_RE}/(\\d)/([a-z]{1,20})$`)))) return handleClick(request, env, ctx, url, m[1], Number(m[2]), m[3]);
  if (p === "/resend/webhook" && request.method === "POST") return handleResendWebhook(request, env);
  if (p === "/admin" || p.startsWith("/admin/")) return handleAdmin(request, env, url);
  return null;
}

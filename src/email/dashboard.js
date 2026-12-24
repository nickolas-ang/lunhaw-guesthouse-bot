// The owner's email dashboard at /admin: sign-ups, the 6-email funnel, upcoming sends and every contact.
// Protected by the ADMIN_KEY password; a signed cookie keeps the owner logged in for 12 hours.
import { getInn, escapeHtml, cleanSecret, safeEqual, sha256Hex, hmacHex, manilaTime, manilaDay } from "../util.js";
import { page } from "../pages.js";
import { fromAddress, isTestMode } from "./resend.js";
import { STEP_COUNT, LINKS, demoSeconds } from "./sequence.js";

const COOKIE = "lunhaw_admin";
const SESSION_S = 12 * 3600;

async function cookieValue(key, exp) {
  return `${exp}.${await hmacHex(await sha256Hex("admin-cookie:" + key), "admin:" + exp)}`;
}

async function loggedIn(request, key) {
  const raw = (request.headers.get("cookie") || "").split(/;\s*/).find((c) => c.startsWith(COOKIE + "="));
  if (!raw) return false;
  const value = raw.slice(COOKIE.length + 1);
  const exp = Number(value.split(".")[0]);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  return safeEqual(value, await cookieValue(key, exp));
}

const STATUS = {
  pending: ["Waiting to confirm", "wait"],
  active: ["In the series", "live"],
  completed: ["Finished", "done"],
  kept: ["Stayed on list", "done"],
  booked: ["Booked · series stopped", "win"],
  unsubscribed: ["Unsubscribed", "off"],
  bounced: ["Bounced", "bad"],
  complained: ["Marked as spam", "bad"],
  invalid: ["Invalid address", "bad"],
  paused: ["Paused (test mode)", "off"],
};

const dayMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", day: "numeric", month: "short" });
const when = (ms) => (ms ? `${dayMonth.format(new Date(ms))}, ${manilaTime(ms)}` : "");
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

function eventText(e) {
  const n = e.step != null && e.step < STEP_COUNT ? `email ${e.step + 1}` : "a personal email";
  const label = LINKS[e.detail]?.label;
  return {
    signup: `signed up (${e.detail || ""})`,
    confirmed: "confirmed their email",
    sent: `was sent ${n}`,
    click: `clicked “${label || e.detail}” in ${n}`,
    hot: "became a hot lead 🔥",
    chat: "opened the chat from an email",
    booked: "asked to book in the chat",
    keep: "chose to stay on the list",
    unsubscribed: "unsubscribed",
    delivered: `${n} was delivered`,
    opened: `opened ${n}`,
    bounced: `${n} bounced`,
    complained: `marked ${n} as spam`,
    note_sent: "was sent your personal email",
    completed: "finished the series",
    skipped: `${n} was skipped after repeated errors`,
    failed: `${n} failed`,
  }[e.type] || e.type;
}

const CSS = `
.dash-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-bottom:6px}
.dash-head h1{margin:0}
.actions{display:flex;gap:8px;flex-wrap:wrap}.actions form{margin:0}.actions .btn,.actions button{margin:0;padding:8px 14px;font-size:14px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 20px}
.chip{font-size:12.5px;background:#fff;border:1px solid #E3DED3;border-radius:999px;padding:4px 11px;color:#3D4B45}
.chip b{color:#1E2A25}.chip.warn{background:#FFF8EA;border-color:#F0DEB8;color:#6B4A12}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:0 0 8px}
@media(max-width:700px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
table.wide{min-width:640px}
.kpi{background:#fff;border:1px solid #E3DED3;border-radius:14px;padding:14px 16px}
.kpi b{display:block;font:700 26px/1.1 Inter,system-ui,sans-serif;color:#174A3B;font-variant-numeric:tabular-nums}
.kpi span{display:block;font-size:13px;color:#5B6A63;margin-top:4px}
.grid2{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:16px}
@media(max-width:900px){.grid2{grid-template-columns:minmax(0,1fr)}}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-size:11.5px;letter-spacing:.5px;text-transform:uppercase;color:#5B6A63;font-weight:600;padding:6px 8px;border-bottom:1px solid #E3DED3;white-space:nowrap}
td{padding:8px;border-bottom:1px solid #F0ECE3;vertical-align:top}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr:last-child td{border-bottom:0}
.bar{display:block;height:8px;border-radius:4px;background:#EEF3F0;min-width:80px}
.bar i{display:block;height:8px;border-radius:4px;background:#2E7D62}
.tag{display:inline-block;font-size:12px;font-weight:600;border-radius:999px;padding:2px 9px;white-space:nowrap}
.tag.live{background:#E3F2EA;color:#1F6B4A}.tag.wait{background:#FFF4DF;color:#8A5A00}.tag.done{background:#EEF1F4;color:#46525E}
.tag.win{background:#1F5E4B;color:#fff}.tag.off{background:#F2F0EC;color:#6B6459}.tag.bad{background:#FBE9E7;color:#A12A1E}
.small{font-size:12.5px;color:#5B6A63}.err{color:#A12A1E;font-size:12px}
.empty{color:#5B6A63;font-size:14px;margin:0}
`;

function loginPage(message = "", status = 200) {
  return page("Email dashboard", `<h1>Email dashboard</h1>
<p class="sub">For the owner of the Lunhaw Garden demo.</p>
<form method="post" action="/admin" class="card"><label for="k"><b>Admin password</b> (the ADMIN_KEY secret)</label>
<input id="k" name="key" type="password" autocomplete="current-password" required>
<button type="submit">Open the dashboard</button></form>${message}`, status);
}

function renderDashboard(env, d) {
  const s = d.byStatus;
  const signups = Object.values(s).reduce((a, b) => a + b, 0);
  const testMode = isTestMode(env);
  const webhook = Boolean(cleanSecret(env.RESEND_WEBHOOK_SECRET));
  const confirmed = d.everConfirmed;
  const demoMins = Math.max(1, Math.round(demoSeconds(env)[STEP_COUNT - 1] / 60));
  const demoTime = `${demoMins} minute${demoMins === 1 ? "" : "s"}`;

  const chips = [
    testMode
      ? `<span class="chip warn"><b>Test mode:</b> sending from onboarding@resend.dev, so emails only reach your Resend account address</span>`
      : `<span class="chip"><b>Sending from</b> ${escapeHtml(fromAddress(env))}</span>`,
    `<span class="chip"><b>Today:</b> ${d.sentToday} of ${d.limit} emails</span>`,
    `<span class="chip"><b>Delivery reports:</b> ${webhook ? "Resend webhook connected" : "not connected (optional)"}</span>`,
    d.lastFailure ? `<span class="chip warn"><b>Last error</b> ${escapeHtml(when(d.lastFailure.at))}: ${escapeHtml(String(d.lastFailure.error).slice(0, 120))}</span>` : "",
  ].join("");

  const kpi = (value, label) => `<div class="kpi"><b>${value}</b><span>${label}</span></div>`;
  const kpis = [
    kpi(signups, "people signed up"),
    kpi(`${pct(confirmed, signups)}%`, `confirmed their email (${confirmed})`),
    kpi(s.active || 0, "in the series right now"),
    kpi(d.totals.sent, `emails sent${d.totals.notes ? ` (${d.totals.notes} personal)` : ""}`),
    kpi(`${pct(d.totals.clickers, confirmed)}%`, `clicked a link (${d.totals.clickers} people)`),
    kpi(d.totals.hot, "hot leads 🔥"),
    kpi(d.totals.booked, "booking requests from email"),
    kpi(`${pct(s.unsubscribed || 0, confirmed)}%`, `unsubscribed (${s.unsubscribed || 0})`),
  ].join("");

  const maxSent = Math.max(1, ...d.funnel.map((f) => f.sent));
  const funnelRows = d.funnel.map((f) => {
    const rate = pct(f.clickers, f.sent);
    return `<tr><td><b>${f.step + 1}. ${escapeHtml(f.name)}</b><br><span class="small">${escapeHtml(f.subject)}</span></td>
<td class="small">${f.day === 0 ? "right after confirming" : `day ${f.day}`}</td>
<td class="num">${f.sent}</td>
<td><span class="bar" title="${f.sent} sent"><i style="width:${pct(f.sent, maxSent)}%"></i></span></td>
<td class="num">${f.clickers}</td><td class="num">${f.sent ? rate + "%" : "–"}</td></tr>`;
  }).join("");

  const upcoming = d.upcoming.length
    ? `<div class="scroll"><table><tr><th>When</th><th>Who</th><th>Email</th></tr>${d.upcoming.map((u) => `<tr>
<td class="num">${escapeHtml(when(u.next_at))}</td><td>${escapeHtml(u.name || u.email)}${u.demo ? ' <span class="small">· demo</span>' : ""}</td>
<td>${u.next_step + 1} of ${STEP_COUNT}</td></tr>`).join("")}</table></div>`
    : `<p class="empty">Nothing scheduled right now.</p>`;

  const contacts = d.contacts.length
    ? `<div class="scroll"><table class="wide"><tr><th>Name</th><th>Email</th><th>Status</th><th>Timing</th><th class="num">Sent</th>
<th class="num">Clicks</th><th>Next email</th><th>Signed up</th></tr>${d.contacts.map((c) => {
      const [label, tone] = STATUS[c.status] || [c.status, "off"];
      const next = c.status === "active" && c.next_at ? `${c.next_step + 1} of ${STEP_COUNT} · ${when(c.next_at)}` : "";
      return `<tr><td>${escapeHtml(c.name || "–")}${c.hot_at ? " 🔥" : ""}</td><td>${escapeHtml(c.email)}</td>
<td><span class="tag ${tone}">${escapeHtml(label)}</span>${c.last_error && c.status !== "completed" ? `<br><span class="err">${escapeHtml(String(c.last_error).slice(0, 90))}</span>` : ""}</td>
<td class="small">${c.demo ? "demo speed" : "real"}</td><td class="num">${c.sent_count}</td><td class="num">${c.clicks}</td>
<td class="small">${escapeHtml(next)}</td><td class="small">${escapeHtml(when(c.created_at))}</td></tr>`;
    }).join("")}</table></div>`
    : `<p class="empty">No sign-ups yet. Share <a href="/guide">your guide page</a>.</p>`;

  const activity = d.activity.length
    ? `<div class="scroll"><table>${d.activity.map((e) => `<tr><td class="num small">${escapeHtml(when(e.at))}</td>
<td><b>${escapeHtml(e.name || e.email || "someone")}</b> ${escapeHtml(eventText(e))}</td></tr>`).join("")}</table></div>`
    : `<p class="empty">No activity yet.</p>`;

  return `<div class="dash-head"><div><p class="sub" style="margin:0 0 4px">Lunhaw Garden · email follow-up</p><h1>Email dashboard</h1></div>
<div class="actions"><a class="btn light" href="/admin">Refresh</a><a class="btn light" href="/admin/contacts.csv">Export CSV</a>
<form method="post" action="/admin/logout"><button class="light" type="submit">Log out</button></form></div></div>
<div class="chips">${chips}</div>
<div class="kpis">${kpis}</div>
<div class="card"><h2>The 6 emails</h2><div class="scroll"><table class="wide">
<tr><th>Email</th><th>Sent on</th><th class="num">Sent</th><th></th><th class="num">Clicked</th><th class="num">Click rate</th></tr>${funnelRows}</table></div>
<p class="small" style="margin:10px 0 0">“Clicked” counts people who tapped a link in that email. Real timing sends at 9 am Philippine time; demo speed sends all ${STEP_COUNT} emails within about ${demoTime}.</p></div>
<div class="grid2"><div class="card"><h2>Recent activity</h2>${activity}</div><div class="card"><h2>Coming up next</h2>${upcoming}</div></div>
<div class="card"><h2>Everyone on the list</h2>${contacts}</div>
<p class="note">Lunhaw Garden is a made-up guesthouse. This dashboard is part of an email follow-up demo built by Rattanak.</p>`;
}

function csvCell(v) {
  const s = v == null ? "" : String(v);
  // Quote everything, and stop spreadsheet apps from treating a cell as a formula.
  return `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : "");

export async function handleAdmin(request, env, url) {
  const key = cleanSecret(env.ADMIN_KEY);
  if (!key) return page("Email dashboard", `<h1>Almost there</h1><p>Add the <code>ADMIN_KEY</code> secret in Cloudflare first.</p>`, 503);
  const inn = getInn(env);
  const secure = url.protocol === "https:" ? "; Secure" : "";

  if (url.pathname === "/admin/logout" && request.method === "POST") {
    return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": `${COOKIE}=; Path=/admin; Max-Age=0; HttpOnly${secure}; SameSite=Strict` } });
  }
  if (url.pathname === "/admin" && request.method === "POST") {
    const allowed = await inn.allowAdminLogin({ ip: request.headers.get("CF-Connecting-IP") || "local" });
    if (!allowed) return loginPage(`<p class="bad">Too many tries. Wait an hour and try again.</p>`, 429);
    const form = await request.formData().catch(() => null);
    if (!safeEqual(cleanSecret(form?.get("key")), key)) return loginPage(`<p class="bad">That password doesn't match ADMIN_KEY.</p>`, 403);
    const exp = Math.floor(Date.now() / 1000) + SESSION_S;
    return new Response(null, {
      status: 303,
      headers: { location: "/admin", "set-cookie": `${COOKIE}=${await cookieValue(key, exp)}; Path=/admin; Max-Age=${SESSION_S}; HttpOnly${secure}; SameSite=Strict` },
    });
  }
  if (!(await loggedIn(request, key))) return loginPage();

  if (url.pathname === "/admin/contacts.csv") {
    const rows = await inn.contactsForExport();
    const head = ["name", "email", "status", "timing", "emails_sent", "clicks", "signed_up", "confirmed", "next_email", "source"];
    const lines = [head.map(csvCell).join(",")].concat(rows.map((r) => [
      r.name, r.email, r.status, r.demo ? "demo" : "real", r.sent_count, r.clicks, iso(r.created_at), iso(r.confirmed_at), iso(r.next_at), r.source,
    ].map(csvCell).join(",")));
    return new Response(lines.join("\r\n") + "\r\n", {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="lunhaw-email-list-${manilaDay(Date.now())}.csv"`,
        "cache-control": "no-store",
      },
    });
  }
  if (url.pathname === "/admin") {
    return page("Email dashboard", renderDashboard(env, await inn.dashboard()), 200, { wide: true, extraCss: CSS });
  }
  return page("Not found", `<h1>Not found</h1><p><a href="/admin">Back to the dashboard</a></p>`, 404);
}

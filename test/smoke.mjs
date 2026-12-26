// End-to-end test against `wrangler dev` running with MOCK=1 (see .dev.vars and the README).
// Run: npx wrangler dev --test-scheduled   (in one terminal)   then   node test/smoke.mjs
import { createHash, createHmac, randomBytes } from "node:crypto";
import { STEPS } from "../src/email/sequence.js";

const BASE = process.env.BASE || "http://127.0.0.1:8787";
const ADMIN_KEY = process.env.ADMIN_KEY || "test-admin-key-123";
const WEBHOOK_SECRET = process.env.RESEND_WEBHOOK_SECRET || "whsec_dGVzdC13ZWJob29rLXNlY3JldC0xMjM0NTY3OA==";
const OWNER = 777001;
const STRANGER = 555002;
const secret = createHash("sha256").update("telegram-webhook:" + ADMIN_KEY).digest("hex").slice(0, 48);

let passed = 0;
function check(cond, label, extra) {
  if (!cond) {
    console.error("FAIL:", label, extra !== undefined ? JSON.stringify(extra, null, 2).slice(0, 1500) : "");
    process.exit(1);
  }
  passed++;
  console.log("ok  -", label);
}

const session = () => randomBytes(16).toString("hex");
async function chat(s, text, lead) {
  const res = await fetch(BASE + "/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: s, text, lead }),
  });
  return res.json();
}
let updateId = 1;
async function tgUpdate(update, headerSecret = secret) {
  const res = await fetch(BASE + "/tg", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": headerSecret },
    body: JSON.stringify({ update_id: updateId++, ...update }),
  });
  await new Promise((r) => setTimeout(r, 400)); // handler runs in waitUntil
  return res.status;
}
const ownerMsg = (text, extra = {}) => ({ message: { message_id: updateId * 10, chat: { id: OWNER, type: "private" }, from: { first_name: "Rattanak" }, text, ...extra } });
const outbox = async () => (await fetch(BASE + "/__mock/outbox")).json();
const lastSent = async () => (await outbox()).filter((e) => e.method === "sendMessage").pop();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Guest page and health
check((await fetch(BASE + "/")).status === 200, "guest page loads");
check((await (await fetch(BASE + "/health")).json()).ok, "health endpoint");

// 2. Setup: wrong password, then right password -> link token
let res = await fetch(BASE + "/setup", { method: "POST", body: new URLSearchParams({ key: "wrong" }) });
check(res.status === 403, "setup rejects a wrong admin password");
res = await fetch(BASE + "/setup", { method: "POST", body: new URLSearchParams({ key: ADMIN_KEY }) });
const setupHtml = await res.text();
check(setupHtml.includes("Claude API key works") && setupHtml.includes("is connected to this site"), "setup checks Claude and Telegram");
check(setupHtml.includes("Resend key works"), "setup checks the Resend key");
const token = (setupHtml.match(/\?start=([A-Za-z0-9]+)/) || [])[1];
check(Boolean(token), "setup shows a one-time Telegram link");
const hook = (await outbox()).find((e) => e.method === "setWebhook");
check(hook && hook.payload.url.endsWith("/tg") && hook.payload.secret_token === secret, "webhook registered with secret");

// 3. Telegram security and owner linking
check((await tgUpdate(ownerMsg("/start " + token), "bad-secret")) === 403, "webhook rejects a bad secret");
await tgUpdate({ message: { message_id: 5, chat: { id: STRANGER, type: "private" }, from: { first_name: "X" }, text: "/start nope" } });
check((await lastSent()).payload.text.includes("private bot"), "strangers are turned away");
await tgUpdate(ownerMsg("/start " + token));
check((await lastSent()).payload.text.includes("Linked!"), "owner linked with the one-time link");
await tgUpdate({ message: { message_id: 6, chat: { id: STRANGER, type: "private" }, from: { first_name: "X" }, text: "/start " + token } });
check((await lastSent()).payload.chat_id === STRANGER, "used link token can't be reused by someone else");

// 4. Guest questions
const g1 = session();
let r = await chat(g1, "Is there a pool?");
check(r.reply.includes("pool") && r.waiting === false, "English question answered", r);
r = await chat(g1, "체크인은 몇 시인가요?");
check(r.reply.includes("체크인"), "Korean question answered in Korean", r);

// 5. Booking flow -> alert with price estimate and buttons
r = await chat(g1, "I want to book a room");
check(r.reply.includes("dates"), "booking: assistant asks for details");
const before = (await outbox()).length;
r = await chat(g1, "BOOKNOW Ji-woo, 15 to 18 Jan, pool view double, 2 adults");
check(r.waiting === true, "booking request marks the chat as waiting", r);
await sleep(400);
const alert = (await outbox()).slice(before).find((e) => e.method === "sendMessage");
check(alert && alert.payload.text.includes("NEW BOOKING REQUEST"), "owner gets a booking alert", alert);
check(alert.payload.text.includes("₱3,200 a night") && alert.payload.text.includes("₱9,600 total"), "alert shows the price estimate", alert.payload.text);
check(alert.payload.text.includes("Fri 15 Jan → Mon 18 Jan 2027 (3 nights)"), "alert shows dates and nights", alert.payload.text);
const kb = alert.payload.reply_markup.inline_keyboard[0].map((b) => b.callback_data);
const code = kb[0].split(":")[1];
check(kb.length === 3 && kb[1] === "c:" + code && kb[2] === "d:" + code, "alert has Reply / Confirm / Decline");

// 6. Owner taps Reply, types an answer -> guest sees it
await tgUpdate({ callback_query: { id: "cb1", data: "r:" + code, message: { message_id: alert.messageId, chat: { id: OWNER } } } });
const prompt = (await outbox()).filter((e) => e.method === "sendMessage").pop();
check(prompt.payload.text.includes("Type your reply") && prompt.payload.reply_markup.force_reply, "Reply asks the owner to type");
await tgUpdate(ownerMsg("Yes, we have the room. See you soon!", { reply_to_message: { message_id: prompt.messageId } }));
check((await lastSent()).payload.text.includes("Sent to Ji-woo"), "owner gets a 'sent' confirmation");
let up = await (await fetch(`${BASE}/api/updates?session=${g1}&after=0`)).json();
check(up.messages.some((m) => m.role === "staff" && m.text.includes("See you soon")), "guest receives the team's reply", up);

// 7. Owner confirms the booking -> guest is told
await tgUpdate({ callback_query: { id: "cb2", data: "c:" + code, message: { message_id: alert.messageId, chat: { id: OWNER } } } });
up = await (await fetch(`${BASE}/api/updates?session=${g1}&after=0`)).json();
check(up.messages.some((m) => m.text.includes("Your booking is confirmed") && m.text.includes("₱9,600")), "confirmation reaches the guest", up);
await tgUpdate({ callback_query: { id: "cb3", data: "c:" + code, message: { message_id: alert.messageId, chat: { id: OWNER } } } });
const answered = (await outbox()).filter((e) => e.method === "answerCallbackQuery").pop();
check(answered.payload.text.includes("already confirmed"), "confirming twice is blocked");

// 8. Korean guest asks for a person -> alert; owner replies with #CODE -> translated
const g2 = session();
await chat(g2, "안녕하세요");
const b2 = (await outbox()).length;
r = await chat(g2, "사람 person 이랑 얘기하고 싶어요");
await sleep(400);
const alert2 = (await outbox()).slice(b2).find((e) => e.method === "sendMessage");
check(alert2 && alert2.payload.text.includes("WANTS A PERSON") && alert2.payload.text.includes("Korean"), "person request alert (Korean guest)", alert2);
const code2 = alert2.payload.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1];
await tgUpdate(ownerMsg(`#${code2} Hello! How can I help?`));
up = await (await fetch(`${BASE}/api/updates?session=${g2}&after=0`)).json();
check(up.messages.some((m) => m.text.startsWith("[Korean]")), "owner reply is translated into Korean", up);
await tgUpdate(ownerMsg(`#${code2} HANTEST Please send your flight number.`));
up = await (await fetch(`${BASE}/api/updates?session=${g2}&after=0`)).json();
const hanReply = up.messages.filter((m) => m.role === "staff").pop();
check(hanReply && hanReply.text.includes("HANTEST") && !/[\u4e00-\u9fff]/.test(hanReply.text), "a Korean translation with Chinese characters is retried", hanReply);

// 9. Unanswered question -> alert, and no repeat alert within 10 minutes
const g3 = session();
const b3 = (await outbox()).length;
await chat(g3, "Can you arrange a birthday cake?");
await chat(g3, "Can you arrange a birthday cake? please");
await sleep(400);
const unans = (await outbox()).slice(b3).filter((e) => e.method === "sendMessage" && e.payload.text.includes("COULDN'T ANSWER"));
check(unans.length === 1, "unanswered question alerts once, not twice", unans.length);

// 10. Claude failure -> polite fallback + alert to owner
const b4 = (await outbox()).length;
r = await chat(session(), "FAIL please");
await sleep(400);
check(r.reply.includes("having trouble") && r.waiting === true, "AI failure gives the guest a polite fallback", r);
check((await outbox()).slice(b4).some((e) => e.method === "sendMessage" && e.payload.text.includes("HAD A PROBLEM")), "AI failure alerts the owner");

// 11. Owner asks a question, and /summary
await tgUpdate(ownerMsg("What did guests ask today?"));
check((await lastSent()).payload.text.includes("chat(s) in the records and the info sheet"), "owner can ask questions about the chats and the info sheet");
await tgUpdate(ownerMsg("/summary"));
const sum = (await lastSent()).payload.text;
check(sum.includes("TODAY SO FAR") && sum.includes("Booking requests:</b> 1 (1 confirmed)") && sum.includes("birthday cake"), "summary has bookings and unanswered questions", sum);
check(/Chats:<\/b> \d+ \(/.test(sum) && sum.includes("Korean"), "summary counts chats by language", sum);

// 11b. The helper's Markdown shows as Telegram formatting, not as stars
await tgUpdate(ownerMsg("BOLDTEST is this reply OK?"));
const boldMsg = (await lastSent()).payload.text;
check(boldMsg.includes("• <b>Price:</b> ₱3,200") && boldMsg.includes("• <b>Cake:</b>") && !boldMsg.includes("**"), "the helper's **bold** and - lists show as bold and • bullets", boldMsg);
check(boldMsg.includes("&lt;yet&gt;"), "the helper's text is still escaped", boldMsg);

// 11c. The owner taps Reply, but Telegram doesn't attach the next message as a reply -> ask before sending
await tgUpdate({ callback_query: { id: "cb-r2", data: "r:" + code, message: { message_id: alert.messageId, chat: { id: OWNER } } } });
await tgUpdate(ownerMsg("Hi Ji-woo! Your room is ready."));
let ask = await lastSent();
check(ask.payload.text.includes("Send this to <b>Ji-woo") && ask.payload.text.includes("Your room is ready"), "an unattached message after Reply asks “Send this to Ji-woo?”", ask.payload);
const [sendData, questionData] = ask.payload.reply_markup.inline_keyboard[0].map((b) => b.callback_data);
check(sendData.startsWith("s:") && questionData.startsWith("q:"), "with Send and “No, it's a question” buttons");
await tgUpdate({ callback_query: { id: "cb-s1", data: sendData, message: { message_id: ask.messageId, chat: { id: OWNER } } } });
check((await lastSent()).payload.text.includes("Sent to Ji-woo"), "Send delivers it");
const cleared = (await outbox()).filter((e) => e.method === "editMessageReplyMarkup").pop();
check(cleared && cleared.payload.message_id === ask.messageId && cleared.payload.reply_markup.inline_keyboard.length === 0, "the Send buttons are taken off", cleared);
up = await (await fetch(`${BASE}/api/updates?session=${g1}&after=0`)).json();
check(up.messages.some((m) => m.role === "staff" && m.text.includes("Your room is ready")), "the guest sees the sent message", up);
await tgUpdate({ callback_query: { id: "cb-s2", data: sendData, message: { message_id: ask.messageId, chat: { id: OWNER } } } });
check((await outbox()).filter((e) => e.method === "answerCallbackQuery").pop().payload.text.includes("expired"), "the same draft can't be sent twice");
await tgUpdate(ownerMsg("Who asked about breakfast?"));
check((await lastSent()).payload.text.includes("Mock answer"), "after sending, the next message goes to the helper again");
// ...and "No, it's a question" sends nothing to the guest
await tgUpdate({ callback_query: { id: "cb-r3", data: "r:" + code, message: { message_id: alert.messageId, chat: { id: OWNER } } } });
await tgUpdate(ownerMsg("Who wanted airport pickup?"));
ask = await lastSent();
const staffBefore = up.messages.filter((m) => m.role === "staff").length;
await tgUpdate({ callback_query: { id: "cb-q1", data: ask.payload.reply_markup.inline_keyboard[0][1].callback_data, message: { message_id: ask.messageId, chat: { id: OWNER } } } });
const qAnswer = (await lastSent()).payload.text;
check(qAnswer.includes("Mock answer to &quot;Who wanted airport pickup?&quot;"), "“No, it's a question” answers it as a question", qAnswer);
up = await (await fetch(`${BASE}/api/updates?session=${g1}&after=0`)).json();
check(up.messages.filter((m) => m.role === "staff").length === staffBefore, "…and sends nothing to the guest", up);
await tgUpdate(ownerMsg("And who asked about breakfast?"));
check((await lastSent()).payload.text.includes("Mock answer"), "after “No”, messages go to the helper again");

// 12. Daily summary via the cron trigger
const b5 = (await outbox()).length;
await fetch(BASE + "/cdn-cgi/handler/scheduled?cron=0+13+*+*+*");
await sleep(500);
check((await outbox()).slice(b5).some((e) => e.method === "sendMessage" && e.payload.text.includes("DAILY SUMMARY")), "9 pm cron sends the daily summary");

// 13. Limits: one chat stops after CHAT_MESSAGE_LIMIT (12 in .dev.vars) guest messages
const g5 = session();
let limited = null;
for (let i = 0; i < 13; i++) {
  r = await chat(g5, "Is there a pool? " + i);
  if (r.limited) { limited = { i, r }; break; }
}
check(limited && limited.i === 12 && limited.r.limited === "chat", "per-chat message limit works", limited);

// 14. History endpoint returns the conversation
const hist = await (await fetch(`${BASE}/api/history?session=${g1}`)).json();
check(hist.messages.length >= 8 && hist.messages[0].role === "guest", "chat history reloads after a page refresh", hist.messages.length);

// ===================== Email guide (Resend is faked with MOCK=1) =====================
const emails = async () => (await outbox()).filter((e) => e.method === "resend.emails");
const seriesTo = async (to) => (await emails()).filter((m) => m.to === to && m.tags.some((t) => t.name === "kind" && t.value === "step"));
const contact = async (email) => (await fetch(`${BASE}/__mock/contact?email=${encodeURIComponent(email)}`)).json();
const tokenIn = (url, prefix) => ((url || "").match(new RegExp(`/${prefix}/([A-Za-z0-9]{24})`)) || [])[1];
async function subscribe(body) {
  const res = await fetch(BASE + "/api/subscribe", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}
async function signUpAndConfirm(name, email, speed) {
  const n = (await emails()).length;
  await subscribe({ name, email, consent: true, speed });
  const token = tokenIn((await emails()).slice(n)[0]?.links.find((l) => l.includes("/c/")), "c");
  await fetch(`${BASE}/c/${token}`);
  await sleep(1500);
  return token;
}
function signed(body, id) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.from(WEBHOOK_SECRET.slice(6), "base64")).update(`${id}.${ts}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": ts, "svix-signature": "v1," + sig, "content-type": "application/json" };
}

// 15. Pages and status
check((await fetch(BASE + "/guide")).status === 200, "guide sign-up page loads");
check((await fetch(BASE + "/bohol-3-days")).status === 200, "the guide itself loads");
const st = await (await fetch(BASE + "/api/email/status")).json();
check(st.ready === true && typeof st.testMode === "boolean", "email status: switched on", st);

// 16. Sign-up checks
let s = await subscribe({ email: "not-an-email", consent: true });
check(s.status === 400 && s.error === "bad_email", "sign-up rejects a bad email address");
s = await subscribe({ email: "ana@example.com" });
check(s.status === 400 && s.error === "consent", "sign-up needs the consent box");
let n0 = (await emails()).length;
s = await subscribe({ email: "bot@example.com", consent: true, website: "http://spam.example" });
check(s.ok && (await emails()).length === n0, "honeypot: bots get 'ok' but no email");
s = await subscribe({ email: "testmode-guest@example.com", consent: true, name: "T" });
check(s.status === 403 && s.error === "test_mode" && !JSON.stringify(s).includes("owner@example.com"),
  "Resend test-mode error is explained without showing the owner's address", s);
check((await contact("testmode-guest@example.com")) === null, "a sign-up that couldn't be emailed isn't stored");

// 17. Ji-woo: demo speed, the whole series
const A = "jiwoo@example.com";
n0 = (await emails()).length;
s = await subscribe({ name: "Ji-woo", email: "JiWoo@Example.com", consent: true, speed: "demo" });
check(s.ok && s.message.includes("confirm your email"), "sign-up accepted", s);
let mails = (await emails()).slice(n0);
check(mails.length === 1 && mails[0].to === A && mails[0].subject.startsWith("Confirm your email"), "a confirmation email goes out first (double opt-in)", mails);
check(!mails[0].headers["List-Unsubscribe"], "the confirmation email carries no marketing headers");
const aToken = tokenIn(mails[0].links.find((l) => l.includes("/c/")), "c");
check(Boolean(aToken) && (await contact(A)).status === "pending", "nothing else is sent until they confirm");
s = await subscribe({ name: "Ji-woo", email: A, consent: true, speed: "demo" });
check(s.ok && s.message.includes("already sent") && (await emails()).length === n0 + 1, "pressing the button twice doesn't send a second email");

res = await fetch(`${BASE}/c/${aToken}`);
let html = await res.text();
check(res.status === 200 && html.includes("You're in, Ji-woo!") && html.includes("/bohol-3-days?lead="), "confirm page welcomes them and links the guide");
await sleep(7000); // DEMO_STEP_SECONDS=0,1,2,3,4,5 in .dev.vars
mails = await seriesTo(A);
check(mails.length === 6, "all 6 follow-up emails go out at demo speed", mails.map((m) => m.subject));
check(mails.map((m) => m.subject).join(" | ") === STEPS.map((x) => x.subject).join(" | "), "the emails arrive in order");
check(mails.every((m) => m.headers["List-Unsubscribe"] === `<${BASE}/u/${aToken}>` && m.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click"),
  "every follow-up email has one-click unsubscribe headers");
check(new Set(mails.map((m) => m.idempotencyKey)).size === 6, "each email has its own idempotency key (no double sends)");
check(mails[0].text.includes("Demo speed · email 1 of 6") && mails[5].text.includes("on day 180"), "demo emails say when they'd really arrive");
let cA = await contact(A);
check(cA.status === "completed" && cA.sent_count === 6 && cA.next_at === null, "the series finishes after email 6", cA);
check((await (await fetch(`${BASE}/c/${aToken}`)).text()).includes("already confirmed"), "using the confirm link again is harmless");

// 18. Clicks and the hot-lead alert
const offerLink = mails[3].links.find((l) => l.includes("/offer"));
const b6 = (await outbox()).length;
res = await fetch(offerLink, { redirect: "manual" });
const loc = res.headers.get("location") || "";
check(res.status === 302 && loc.startsWith(BASE + "/?lead=") && loc.includes("GARDEN3"), "tracked link opens the chat with the offer question ready", loc);
await sleep(500);
const hotAlerts = () => outbox().then((o) => o.slice(b6).filter((e) => e.method === "sendMessage" && e.payload.text.includes("HOT LEAD")));
const hot = (await hotAlerts())[0];
check(hot && hot.payload.text.includes(A) && hot.payload.text.includes("GARDEN3"), "tapping the offer sends a 🔥 hot-lead alert to Telegram", hot);
const eButton = hot.payload.reply_markup.inline_keyboard[0][0];
check(eButton.callback_data.startsWith("e:"), "the alert has an Email them button");
await fetch(offerLink, { redirect: "manual" });
await fetch(offerLink, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (compatible; SafeLinks scanner)" } });
await sleep(400);
check((await hotAlerts()).length === 1, "the hot-lead alert comes only once");
check((await contact(A)).clicks === 2, "link scanners aren't counted as clicks", await contact(A));
res = await fetch(`${BASE}/r/${aToken}/0/evil`, { redirect: "manual" });
check(res.status === 302 && res.headers.get("location") === BASE + "/", "made-up link names can't redirect anywhere else");
res = await fetch(`${BASE}/k/${aToken}`);
check((await res.text()).includes("staying on our list") && (await contact(A)).status === "kept", "“Yes, keep me posted” keeps them on the list");

// 19. The owner emails the hot lead from Telegram
await tgUpdate({ callback_query: { id: "cb-e", data: eButton.callback_data, message: { message_id: hot.messageId, chat: { id: OWNER } } } });
const ePrompt = (await outbox()).filter((e) => e.method === "sendMessage").pop();
check(ePrompt.payload.text.includes("Type a short email") && ePrompt.payload.reply_markup.force_reply, "Email them asks the owner to type a note");
n0 = (await emails()).length;
await tgUpdate(ownerMsg("Hi Ji-woo! Your free pickup is ready.\nShall I hold a Pool View Double for you?", { reply_to_message: { message_id: ePrompt.messageId } }));
let note = (await emails()).slice(n0)[0];
check(note && note.to === A && note.subject.includes("A note from") && note.text.includes("Shall I hold a Pool View Double"), "the owner's note is emailed", note);
check(note.text.includes("Rattanak, Lunhaw Garden") && note.headers["List-Unsubscribe"], "the note is signed by the owner and has an unsubscribe link");
check((await lastSent()).payload.text.includes("Emailed Ji-woo"), "the owner sees that it was sent");
n0 = (await emails()).length;
await tgUpdate(ownerMsg("Replying straight to the alert works too.", { reply_to_message: { message_id: hot.messageId } }));
check((await emails()).slice(n0).length === 1, "replying to the hot-lead alert itself also sends an email");
// Email them, but the app doesn't attach the note as a reply -> ask first, then Send emails it
await tgUpdate({ callback_query: { id: "cb-e2", data: eButton.callback_data, message: { message_id: hot.messageId, chat: { id: OWNER } } } });
await tgUpdate(ownerMsg("See you in Bohol soon!"));
const eAsk = await lastSent();
check(eAsk.payload.text.includes("Email this to <b>Ji-woo</b>?") && eAsk.payload.reply_markup.inline_keyboard[0][0].callback_data.startsWith("s:"), "an unattached note after Email them asks first", eAsk.payload);
n0 = (await emails()).length;
await tgUpdate({ callback_query: { id: "cb-es", data: eAsk.payload.reply_markup.inline_keyboard[0][0].callback_data, message: { message_id: eAsk.messageId, chat: { id: OWNER } } } });
check((await emails()).slice(n0).some((m) => m.to === A && m.text.includes("See you in Bohol soon")), "…and Send emails it");

// 20. Bo: real timing, then one-click unsubscribe
const B = "bo@example.com";
const bToken = await signUpAndConfirm("Bo", B, "real");
let cB = await contact(B);
check((await seriesTo(B)).length === 1 && cB.status === "active" && cB.next_step === 1, "real timing: email 1 at once, email 2 waits", cB);
const nineAm = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: false }).format(new Date(cB.next_at));
check(cB.next_at - cB.confirmed_at > 24 * 3600e3 && nineAm === "09:00", "email 2 is booked for 9:00 am Philippine time, 2 days later", { nineAm, next: new Date(cB.next_at) });
check(cB.alarm !== null && Math.abs(cB.alarm - cB.next_at) < 2000, "the scheduler's alarm is set for it", cB);
res = await fetch(`${BASE}/u/${bToken}`);
check((await res.text()).includes("Yes, unsubscribe me") && (await contact(B)).status === "active", "opening the unsubscribe link only asks (so link scanners can't unsubscribe anyone)");
res = await fetch(`${BASE}/u/${bToken}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
cB = await contact(B);
check(res.status === 200 && cB.status === "unsubscribed" && cB.next_at === null, "one-click unsubscribe (Gmail/Apple button) stops the emails", cB);
n0 = (await emails()).length;
s = await subscribe({ email: B, consent: true, speed: "demo" });
check(s.ok && (await contact(B)).status === "pending" && (await emails()).length === n0 + 1, "someone who unsubscribed can sign up again, but must confirm again");

// 21. Cara: Resend reports a bounce through the webhook
const C = "cara@example.com";
await signUpAndConfirm("Cara", C, "real");
const cMail = (await seriesTo(C))[0];
const bounceBody = JSON.stringify({ type: "email.bounced", created_at: new Date().toISOString(), data: { email_id: cMail.id, to: [C] } });
res = await fetch(BASE + "/resend/webhook", { method: "POST", headers: { ...signed(bounceBody, "msg_x1"), "svix-signature": "v1,AAAA" }, body: bounceBody });
check(res.status === 401 && (await contact(C)).status === "active", "a webhook with a bad signature is refused");
res = await fetch(BASE + "/resend/webhook", { method: "POST", headers: signed(bounceBody, "msg_x1"), body: bounceBody });
check(res.status === 200 && (await contact(C)).status === "bounced" && (await contact(C)).next_at === null, "a bounce report stops all emails to that address");
res = await fetch(BASE + "/resend/webhook", { method: "POST", headers: signed(bounceBody, "msg_x1"), body: bounceBody });
check(res.status === 200, "a repeated webhook is accepted and ignored");
n0 = (await emails()).length;
s = await subscribe({ email: C, consent: true });
check(s.ok && (await emails()).length === n0, "a bounced address is never emailed again");

// 22. Dana: comes from an email to the chat and books -> the alert says so, and her emails stop
const D = "dana@example.com";
await signUpAndConfirm("Dana", D, "real");
const guideLink = (await seriesTo(D))[0].links.find((l) => l.includes("/guide"));
res = await fetch(guideLink, { redirect: "manual" });
const lead = new URL(res.headers.get("location")).searchParams.get("lead");
check(/^[A-Za-z0-9]{10}$/.test(lead), "guide link carries the reader's ref", res.headers.get("location"));
const g7 = session();
await chat(g7, "Hi, I read your email", lead);
const b7 = (await outbox()).length;
await chat(g7, "BOOKNOW Dana, 15 to 18 Jan, pool view double, 2 adults", lead);
await sleep(500);
const leadAlert = (await outbox()).slice(b7).find((e) => e.method === "sendMessage" && e.payload.text.includes("BOOKING REQUEST"));
check(leadAlert && leadAlert.payload.text.includes("Came from your email guide") && leadAlert.payload.text.includes(D) &&
  leadAlert.payload.text.includes("follow-up emails have stopped"), "the booking alert says she came from the email guide", leadAlert?.payload.text);
const cD = await contact(D);
check(cD.status === "booked" && cD.next_at === null, "booking stops her follow-up emails", cD);

// 23. Telegram: /leads and the summary
await tgUpdate(ownerMsg("/leads"));
const leadsMsg = (await lastSent()).payload.text;
check(leadsMsg.includes("EMAIL GUIDE") && leadsMsg.includes(A) && leadsMsg.includes("🔥") && leadsMsg.includes("/admin"), "/leads lists the sign-ups", leadsMsg);
await tgUpdate(ownerMsg("/summary"));
const sum2 = (await lastSent()).payload.text;
check(sum2.includes("<b>Email guide:</b>") && sum2.includes("hot lead") && sum2.includes("unsubscribed"), "the summary includes email numbers", sum2);

// 24. Dashboard
res = await fetch(BASE + "/admin");
check(res.status === 200 && (await res.text()).includes("Admin password"), "the dashboard asks for the password");
res = await fetch(BASE + "/admin", { method: "POST", body: new URLSearchParams({ key: "wrong" }), redirect: "manual" });
check(res.status === 403, "the dashboard rejects a wrong password");
res = await fetch(BASE + "/admin", { method: "POST", body: new URLSearchParams({ key: ADMIN_KEY }), redirect: "manual" });
const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
check(res.status === 303 && cookie.startsWith("lunhaw_admin=") && /HttpOnly/.test(res.headers.get("set-cookie")), "the right password sets a login cookie");
res = await fetch(BASE + "/admin", { headers: { cookie } });
html = await res.text();
check(html.includes("Email dashboard") && html.includes(A) && html.includes("Booked") && html.includes("The 6 emails") && !html.includes(aToken),
  "the dashboard shows the list and the funnel, without secret link tokens");
res = await fetch(BASE + "/admin/contacts.csv", { headers: { cookie } });
const csv = await res.text();
check((res.headers.get("content-type") || "").includes("text/csv") && csv.startsWith('"name","email"') && csv.includes(A), "the list exports as CSV");
res = await fetch(BASE + "/admin/contacts.csv", { headers: { cookie: "lunhaw_admin=99999999999.fake" } });
check(!(await res.text()).includes(A), "a forged cookie can't open the list");

// 25. Clean-up: sign-ups that never confirm are deleted after 7 days
const P = "pat@example.com";
await subscribe({ email: P, consent: true });
await fetch(`${BASE}/__mock/age?email=${P}&days=8`);
const tidy = await (await fetch(BASE + "/__mock/maintenance")).json();
check(tidy.purged >= 1 && (await contact(P)) === null, "unconfirmed sign-ups are deleted after 7 days");

console.log(`\nAll ${passed} checks passed.`);

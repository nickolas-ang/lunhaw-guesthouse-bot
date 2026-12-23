// End-to-end test against `wrangler dev` running with MOCK=1 (see .dev.vars).
// Run: npx wrangler dev --test-scheduled   (in one terminal)   then   node test/smoke.mjs
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.BASE || "http://127.0.0.1:8787";
const ADMIN_KEY = process.env.ADMIN_KEY || "test-admin-key-123";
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
async function chat(s, text) {
  const res = await fetch(BASE + "/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: s, text }),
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
check((await lastSent()).payload.text.includes("chat(s) in the records"), "owner can ask questions about the chats");
await tgUpdate(ownerMsg("/summary"));
const sum = (await lastSent()).payload.text;
check(sum.includes("TODAY SO FAR") && sum.includes("Booking requests:</b> 1 (1 confirmed)") && sum.includes("birthday cake"), "summary has bookings and unanswered questions", sum);
check(/Chats:<\/b> \d+ \(/.test(sum) && sum.includes("Korean"), "summary counts chats by language", sum);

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

console.log(`\nAll ${passed} checks passed.`);

// Unit checks for the email schedule and templates (plain Node, no server needed): node test/schedule.test.mjs
import { dueAt, demoSeconds, linkTarget, STEPS, STEP_COUNT, REAL_DAYS, stepEmail, confirmEmail, noteEmail } from "../src/email/sequence.js";
import { renderEmail } from "../src/email/templates.js";
import { verifySvix } from "../src/email/webhook.js";
import { createHmac, randomBytes } from "node:crypto";

let passed = 0;
function check(cond, label, extra) {
  if (!cond) {
    console.error("FAIL:", label, extra !== undefined ? JSON.stringify(extra, null, 2) : "");
    process.exit(1);
  }
  passed++;
  console.log("ok  -", label);
}

// Real timing: confirmed Thu 24 Dec 2026, 8:15 pm Manila (12:15 UTC).
const confirmedAt = Date.parse("2026-12-24T20:15:00+08:00");
const iso = (ms) => new Date(ms).toISOString();
check(dueAt({ confirmedAt, demo: false, step: 0 }) === confirmedAt, "email 1 goes out right after confirming");
check(iso(dueAt({ confirmedAt, demo: false, step: 1 })) === "2026-12-26T01:00:00.000Z", "email 2: day 2 at 9 am Manila");
check(iso(dueAt({ confirmedAt, demo: false, step: 2 })) === "2026-12-31T01:00:00.000Z", "email 3: day 7 at 9 am Manila");
check(iso(dueAt({ confirmedAt, demo: false, step: 3 })) === "2027-01-23T01:00:00.000Z", "email 4: day 30");
check(iso(dueAt({ confirmedAt, demo: false, step: 4 })) === "2027-03-24T01:00:00.000Z", "email 5: day 90");
check(iso(dueAt({ confirmedAt, demo: false, step: 5 })) === "2027-06-22T01:00:00.000Z", "email 6: day 180 (six months)");
// Late at night in UTC but already the next day in Manila: the Manila date counts.
const lateUtc = Date.parse("2026-12-24T17:30:00Z"); // 1:30 am on 25 Dec in Manila
check(iso(dueAt({ confirmedAt: lateUtc, demo: false, step: 1 })) === "2026-12-27T01:00:00.000Z", "days count from the Manila date");

// Demo speed
check(dueAt({ confirmedAt, demo: true, step: 5 }) - confirmedAt === 600000, "demo speed: email 6 after 10 minutes");
check(JSON.stringify(demoSeconds({ DEMO_STEP_SECONDS: "0,1,2,3,4,5" })) === "[0,1,2,3,4,5]", "DEMO_STEP_SECONDS is read");
check(demoSeconds({ DEMO_STEP_SECONDS: "5,1" })[5] === 600, "bad DEMO_STEP_SECONDS falls back to the default");
check(STEP_COUNT === 6 && REAL_DAYS.join() === "0,2,7,30,90,180", "6 emails on day 0, 2, 7, 30, 90, 180");

// Links only go to our own pages
check(linkTarget("guide", "ABCDEFGH23") === "/bohol-3-days?lead=ABCDEFGH23", "guide link keeps the reader's ref");
check(linkTarget("offer", "ABCDEFGH23").startsWith("/?lead=ABCDEFGH23&ask=I%27d+like+to+book"), "offer link prefills the chat");
check(linkTarget("https://evil.example") === "/" && linkTarget("nope") === "/", "unknown link keys go to the home page");

// Every email renders, with an unsubscribe link and nothing missing
const origin = "https://lunhaw.example";
const footer = { kind: "marketing", host: "lunhaw.example", unsubscribeUrl: `${origin}/u/TOKEN` };
for (let i = 0; i < STEP_COUNT; i++) {
  const content = stepEmail(i, {
    name: "Ji-woo", link: (k) => `${origin}/r/TOKEN/${i}/${k}`, keepUrl: `${origin}/k/TOKEN`, unsubscribeUrl: `${origin}/u/TOKEN`,
  });
  const { html, text } = renderEmail({ ...content, banner: `Demo speed · email ${i + 1} of 6`, footer });
  check(!/undefined|null|\*\*/.test(html) && !/undefined|\*\*/.test(text), `email ${i + 1} has no missing values`);
  check(html.includes("Hi Ji-woo,") && text.includes("Hi Ji-woo,"), `email ${i + 1} greets by name`);
  check(html.includes(`${origin}/u/TOKEN`) && text.includes(`${origin}/u/TOKEN`), `email ${i + 1} has an unsubscribe link`);
  check(STEPS[i].subject.length <= 50 && STEPS[i].preheader.length <= 90, `email ${i + 1} subject and preview text are short`);
  check(html.length < 60000, `email ${i + 1} is small enough not to be clipped by Gmail`, html.length);
}
const escaped = renderEmail({ ...stepEmail(0, { name: "<b>x</b>", link: () => "#" }), footer });
check(escaped.html.includes("Hi &lt;b&gt;x&lt;/b&gt;,"), "names are escaped in HTML");
const conf = renderEmail({ ...confirmEmail({ name: "", confirmUrl: `${origin}/c/TOKEN` }), footer: { ...footer, kind: "transactional" } });
check(conf.html.includes("Hi there,") && conf.html.includes("/c/TOKEN") && !conf.html.includes("/u/TOKEN"), "confirmation email: no name needed, no unsubscribe");
const note = renderEmail({ ...noteEmail({ name: "Ana", text: "Hello Ana!\nWe have a room.", ownerName: "Rattanak", link: (k) => `${origin}/r/T/8/${k}` }), footer });
check(note.text.includes("Hello Ana!") && note.text.includes("We have a room.") && note.text.includes("Rattanak, Lunhaw Garden"), "owner's note keeps their words and signature");

// Resend webhook signatures (Svix)
const secretBytes = randomBytes(24);
const secret = "whsec_" + secretBytes.toString("base64");
const body = JSON.stringify({ type: "email.bounced", data: { email_id: "abc" } });
const ts = String(Math.floor(Date.now() / 1000));
const sig = createHmac("sha256", secretBytes).update(`msg_1.${ts}.${body}`).digest("base64");
check(await verifySvix(secret, { id: "msg_1", timestamp: ts, signature: `v1,${sig}` }, body), "valid webhook signature accepted");
check(await verifySvix(secret, { id: "msg_1", timestamp: ts, signature: `v1,bad v1,${sig}` }, body), "any matching signature in the list is fine");
check(!(await verifySvix(secret, { id: "msg_1", timestamp: ts, signature: `v1,${sig}` }, body + " ")), "changed body rejected");
check(!(await verifySvix(secret, { id: "msg_1", timestamp: String(Number(ts) - 600), signature: `v1,${sig}` }, body)), "old timestamp rejected");

// Resend key: common paste mistakes are fixed, and the setup page can say what's wrong without showing the key
const { resendKey, describeResendKey } = await import("../src/email/resend.js");
const good = "re_AbCdEfGh_1234567890abcdefghijklmn";
check(resendKey(` Bearer ${good}\n`) === good, "a pasted “Bearer ” and line break are removed from the key");
check(resendKey(`RESEND_API_KEY=${good}`) === good && resendKey(`"${good.slice(0, 10)}\n ${good.slice(10)}"`) === good,
  "a pasted name, quote marks or a line break inside are removed");
const d = describeResendKey(good);
check(d.problems.length === 0 && d.start === "re_AbCd" && d.end === "klmn" && d.length === 36, "a complete key is described by its start and end only", d);
check(describeResendKey("re_AbCd...klmn").problems.some((p) => p.includes("shortened")), "a shortened preview key is spotted");
check(describeResendKey("re_Ab••••klmn").problems.some((p) => p.includes("shortened")), "a masked key with dots is spotted");
check(describeResendKey("sk-ant-api03-" + "x".repeat(90)).problems[0].includes("Claude key"), "a Claude key pasted by mistake is spotted");
check(describeResendKey("1234567890:AAH" + "x".repeat(30)).problems[0].includes("Telegram"), "a Telegram token pasted by mistake is spotted");
check(describeResendKey("re_abc").problems.some((p) => p.includes("too short")), "a cut-off key is spotted");

console.log(`\nAll ${passed} schedule and template checks passed.`);

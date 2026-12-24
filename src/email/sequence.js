// The "3 easy days in Bohol" email series: when each email goes out, where its links go, and what it says.
// Plain functions only (no Cloudflare imports), so they can be tested in Node.
import { manilaDay } from "../util.js";

const DAY = 86400000;

// Real timing, in days after the guest confirms. Email 1 goes out at once, the others at 9 am Philippine time.
export const REAL_DAYS = [0, 2, 7, 30, 90, 180];
export const SEND_HOUR_MANILA = 9;
export const STEP_COUNT = REAL_DAYS.length;
// Demo speed, in seconds after confirming (DEMO_STEP_SECONDS in wrangler.jsonc): all 6 emails in 10 minutes.
export const DEFAULT_DEMO_SECONDS = [0, 60, 120, 240, 420, 600];
// Click links in a personal note from the owner use this step number.
export const NOTE_STEP = 8;

export function demoSeconds(env) {
  const parts = String(env?.DEMO_STEP_SECONDS || "").split(",").map((s) => Number(s.trim()));
  const ok = parts.length === STEP_COUNT &&
    parts.every((n, i) => Number.isFinite(n) && n >= 0 && (i === 0 || n >= parts[i - 1]));
  return ok ? parts : DEFAULT_DEMO_SECONDS;
}

// When email number `step` (0-5) is due, as epoch ms.
export function dueAt({ confirmedAt, demo, step, demoSecs = DEFAULT_DEMO_SECONDS }) {
  if (demo) return confirmedAt + demoSecs[step] * 1000;
  if (step === 0) return confirmedAt;
  // 9 am in the Philippines (UTC+8, no daylight saving) on the confirmation date + N days.
  const hour = String(SEND_HOUR_MANILA).padStart(2, "0");
  return Date.parse(`${manilaDay(confirmedAt)}T${hour}:00:00+08:00`) + REAL_DAYS[step] * DAY;
}

// Where each tracked link goes. Only these on-site pages are allowed, so /r/ links can't redirect anywhere else.
export const LINKS = {
  guide: { path: "/bohol-3-days", label: "Open my guide" },
  chat: { path: "/", label: "Ask us anything" },
  tours: { path: "/", ask: "Can you book the island-hopping trip for us?", label: "Ask about island hopping" },
  rooms: { path: "/", ask: "Which rooms do you have, and how much are they?", label: "See rooms and prices" },
  offer: {
    path: "/", ask: "I'd like to book 3 nights or more with code GARDEN3 (free airport pickup).",
    label: "Claim my free pickup", hot: true,
  },
  countryside: { path: "/", ask: "Can you book the countryside tour to the Chocolate Hills for us?", label: "Plan my countryside day" },
};

export function linkTarget(key, ref) {
  const link = LINKS[key];
  if (!link) return "/";
  const q = new URLSearchParams();
  if (ref) q.set("lead", ref);
  if (link.ask) q.set("ask", link.ask);
  const qs = q.toString();
  return link.path + (qs ? "?" + qs : "");
}

const hi = (name) => (name ? `Hi ${name},` : "Hi there,");

// Content blocks: { p }, { list }, { times }, { button: [label, url] }, { link: [label, url] }, { box }, { small }.
// **double stars** make bold text. templates.js turns blocks into the HTML and plain-text versions.
export const STEPS = [
  {
    name: "Welcome + guide",
    subject: "Your guide: 3 easy days in Bohol",
    preheader: "Beaches, dolphins at sunrise and the Chocolate Hills, planned for you.",
    body: ({ name, link }) => [
      { p: hi(name) },
      { p: "Here's your free guide: a simple plan for three relaxed days on Bohol, from the people who live here." },
      { button: ["Open my guide", link("guide")] },
      { p: "A quick look inside:" },
      {
        list: [
          "**Day 1:** Alona Beach, quiet Dumaluan Beach and a cave with a hidden lagoon",
          "**Day 2:** dolphins at sunrise, turtles at Balicasag and a white sandbar",
          "**Day 3:** the Chocolate Hills, the tiny tarsiers and the Loboc River",
        ],
      },
      { p: "Over the next few weeks we'll send you a few short emails with the tips most visitors only learn once they're here. You can stop them at any time." },
      { link: ["Got a question? Our assistant answers in any language, day or night.", link("chat")] },
    ],
  },
  {
    name: "The 6 am secret",
    subject: "The 6 am secret most visitors miss",
    preheader: "Why the best island-hopping boats leave before breakfast.",
    body: ({ name, link }) => [
      { p: hi(name) },
      { p: "Here's a tip most visitors learn too late: on Bohol, the sea is at its best before breakfast." },
      { p: "Island-hopping boats leave Panglao at **6 am**, because that's when dolphins are easiest to spot. Sightings are common, but never guaranteed. Then you snorkel with turtles at Balicasag and walk out on the Virgin Island sandbar, back by noon." },
      { p: "Before you go:" },
      {
        list: [
          "Book by 6 pm the day before",
          "Bring about **₱500 in cash** per person for island fees",
          "Pack water and snacks: Virgin Island has had no vendor stalls since it reopened in February 2026",
          "Use reef-safe sunscreen, and watch the turtles from a distance",
        ],
      },
      { p: "Our shared boat trip is **₱1,500 per person**, with snorkel gear and a life vest. A private boat for up to 6 guests is ₱4,500." },
      { button: ["Ask about island hopping", link("tours")] },
    ],
  },
  {
    name: "A day at Lunhaw Garden",
    subject: "What a day at Lunhaw Garden looks like",
    preheader: "Breakfast in the garden, the beach by 9, sunset on the roof.",
    body: ({ name, link }) => [
      { p: hi(name) },
      { p: "People often ask what staying with us is really like. So here's an ordinary day:" },
      {
        times: [
          ["7:30 am", "Tapsilog or banana pancakes in the garden café (₱280)"],
          ["9 am", "A 5-minute walk to Alona Beach, with our free beach towels and snorkel gear"],
          ["2 pm", "A swim in the garden pool while the sun is at its hottest"],
          ["5:30 pm", "Sunset drinks on the roof deck, local beer from ₱90"],
          ["10 pm", "Quiet hours begin, with a night guard at the gate"],
        ],
      },
      { p: "Rooms start at **₱1,800 a night** from June to November and ₱2,400 from December to May, with taxes included." },
      { button: ["See rooms and prices", link("rooms")] },
    ],
  },
  {
    name: "Free pickup offer",
    subject: "A free airport pickup, on us",
    preheader: "Book 3 nights or more direct and we'll meet you at the airport.",
    body: ({ name, link }) => [
      { p: hi(name) },
      { p: "It's been a month since you got our Bohol guide, so here's a small thank-you." },
      { box: "Book **3 nights or more** directly with us and use code **GARDEN3**: we'll pick you up at Bohol-Panglao airport for free (a car for up to 3 guests, normally ₱500)." },
      { p: "Our driver waits in arrivals with your name on a sign and tracks your flight, so a late landing is no problem." },
      { button: ["Claim my free pickup", link("offer")] },
      { small: "How it works: book in the chat on our website, mention GARDEN3, and send us your flight at least 24 hours before you land. One pickup per booking." },
    ],
  },
  {
    name: "Chocolate Hills",
    subject: "When the Chocolate Hills turn brown",
    preheader: "The best months for the hills, the tarsiers and the river.",
    body: ({ name, link }) => [
      { p: hi(name) },
      { p: "Bohol's famous Chocolate Hills are green for most of the year. In the dry months, roughly March to May, the grass dries out and they turn the chocolate brown that gave them their name." },
      { p: "Our countryside day (**₱3,800 per car**, up to 4 guests) takes in:" },
      {
        list: [
          "The Chocolate Hills viewpoint",
          "The Tarsier Conservation Area (quiet voices, no flash)",
          "A lunch cruise stop on the Loboc River",
          "The Man-made Forest and Baclayon Church",
        ],
      },
      { p: "Entrance fees and the lunch cruise are paid on the day, so bring some cash." },
      { box: "Your code **GARDEN3** still gets you a free airport pickup when you book 3 nights or more." },
      { button: ["Plan my countryside day", link("countryside")] },
    ],
  },
  {
    name: "Stay or go",
    subject: "Still dreaming of Bohol?",
    preheader: "One tap to stay on our list, or to stop our emails.",
    body: ({ name, keepUrl, unsubscribeUrl }) => [
      { p: hi(name) },
      { p: "It's been about six months since you got our Bohol guide. We only want to write to people who want to hear from us, so this is our last automatic email." },
      { p: "Would you like to stay on our list? We write a few times a year with offers and island news." },
      { button: ["Yes, keep me posted", keepUrl] },
      { link: ["No thanks, unsubscribe me", unsubscribeUrl] },
      { p: "If we don't hear from you, we'll stop here. Thanks for reading, and we hope to see you in Panglao one day." },
    ],
  },
];

export function stepEmail(step, ctx) {
  const s = STEPS[step];
  return { subject: s.subject, preheader: s.preheader, blocks: s.body(ctx) };
}

export function confirmEmail({ name, confirmUrl }) {
  return {
    subject: "Confirm your email to get your Bohol guide",
    preheader: "One tap and your free 3-day guide is on its way.",
    blocks: [
      { p: hi(name) },
      { p: "Thanks for asking for our free guide, **3 easy days in Bohol**. Tap the button to confirm your email, and we'll send it right away." },
      { button: ["Yes, send me the guide", confirmUrl] },
      { small: "If you didn't ask for this, just ignore this email. We won't write again." },
    ],
  };
}

// A personal email the owner writes in Telegram.
export function noteEmail({ name, text, ownerName, link }) {
  const paragraphs = String(text).split(/\n+/).map((t) => t.trim()).filter(Boolean).map((t) => ({ p: t }));
  return {
    subject: "A note from the Lunhaw Garden team",
    preheader: String(text).replace(/\s+/g, " ").slice(0, 90),
    blocks: [{ p: hi(name) }, ...paragraphs, { button: ["Reply in our chat", link("chat")] }],
    signoff: ownerName ? `${ownerName}, Lunhaw Garden` : "The Lunhaw Garden team",
  };
}

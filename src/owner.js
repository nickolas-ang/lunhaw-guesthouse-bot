// The owner's side, on Telegram: alerts, replies to guests, confirm/decline, questions, summaries,
// and the email list (hot-lead alerts, personal emails, /leads).
import { getInn, escapeHtml, ownerHtml, manilaTime, manilaLongDay, manilaMidnight, shortDate } from "./util.js";
import { tg, sendMessage, buttons } from "./telegram.js";
import { translateForGuest, answerOwner } from "./claude.js";
import { estimateStay, peso } from "./rates.js";
import { LINKS, STEP_COUNT } from "./email/sequence.js";
import KNOWLEDGE from "./knowledge.md";

const DAY = 86400000;
const PRIVATE = "This is a private bot for the Lunhaw Garden team.";

const ALERT_TITLES = {
  booking: "🛎 <b>NEW BOOKING REQUEST</b>",
  booking_update: "🛎 <b>UPDATED BOOKING REQUEST</b>",
  human: "🙋 <b>A GUEST WANTS A PERSON</b>",
  complaint: "⚠️ <b>COMPLAINT</b>",
  emergency: "🚨 <b>EMERGENCY</b>",
  unanswered: "❓ <b>QUESTION THE ASSISTANT COULDN'T ANSWER</b>",
  error: "🔧 <b>THE ASSISTANT HAD A PROBLEM</b>",
};

const WAITING_REASON = {
  booking: "booking request",
  booking_update: "booking request",
  human: "asked for a person",
  complaint: "complaint",
  emergency: "emergency",
  unanswered: "question I couldn't answer",
  error: "assistant problem",
};

export const HELP = [
  "<b>How to use this bot</b>",
  "• Alerts arrive here when a guest books, asks for a person, complains, or asks something the sheet doesn't cover.",
  "• Tap <b>Reply</b> under an alert (or reply to it) and type your answer. I translate it into the guest's language.",
  "• Tap <b>Confirm</b> or <b>Decline</b> on a booking request to tell the guest.",
  "• Ask me anything about your chats or your info sheet, like “What did guests ask today?” or “Who wanted airport pickup?”",
  "• /summary shows today so far. A daily summary arrives at 9 pm.",
  "• 🔥 Hot-lead alerts arrive when an email reader taps the offer or clicks 3 links. Tap <b>Email them</b> to send a personal note.",
  "• /leads shows your email sign-ups.",
].join("\n");

const LEAD_STATUS = {
  pending: "waiting to confirm",
  active: "in the series",
  completed: "finished the series",
  kept: "stayed on the list",
  booked: "booked in the chat",
  unsubscribed: "unsubscribed",
  bounced: "bounced",
  complained: "marked an email as spam",
  invalid: "has an invalid address",
  paused: "is paused",
};

function leadProgress(l) {
  if (l.status === "active") return `email ${l.sent} of ${l.steps} sent`;
  if (l.status === "completed") return `got all ${l.steps} emails`;
  return LEAD_STATUS[l.status] || l.status;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const isEnglish = (lang) => !lang || /^english$/i.test(lang);
const guestLabel = (conv) => (conv.guestName ? `${conv.guestName} (#${conv.code})` : `Guest #${conv.code}`);

function bookingLines(booking) {
  const lines = [];
  const est = estimateStay(booking.room, booking.check_in, booking.check_out);
  if (booking.check_in || booking.check_out) {
    const nights = est ? ` (${est.nights} night${est.nights === 1 ? "" : "s"})` : "";
    const year = (booking.check_out || booking.check_in || "").slice(0, 4);
    lines.push(`<b>Dates:</b> ${escapeHtml(shortDate(booking.check_in))} → ${escapeHtml(shortDate(booking.check_out))} ${escapeHtml(year)}${nights}`);
  }
  if (booking.room) {
    let price = "";
    if (est) {
      const rate = est.perNight ? `${peso(est.perNight)} a night · ` : "";
      const disc = est.discount ? ` after 10% long-stay discount` : "";
      price = ` · ${rate}${peso(est.total)} total${disc} (estimate)`;
    }
    lines.push(`<b>Room:</b> ${escapeHtml(est ? est.room : booking.room)}${price}`);
  }
  if (booking.guests) lines.push(`<b>Guests:</b> ${escapeHtml(booking.guests)}`);
  if (booking.arrival) lines.push(`<b>Arrival:</b> ${escapeHtml(booking.arrival)}`);
  if (booking.requests) lines.push(`<b>Requests:</b> ${escapeHtml(booking.requests)}`);
  if (booking.contact) lines.push(`<b>Reply by:</b> ${escapeHtml(booking.contact)}`);
  return lines;
}

// Called after a guest message that needs the team.
export async function sendAlert(env, fin, result, errorText) {
  const inn = getInn(env);
  const owner = await inn.owner();
  if (!owner || !fin.alert) return;
  const conv = fin.conv;
  const lang = conv.language || result.language || "English";
  const lines = [
    `${ALERT_TITLES[fin.alert] || "<b>ALERT</b>"} · ${manilaTime(Date.now())}`,
    `<b>Guest:</b> ${escapeHtml(guestLabel(conv))} · writes in ${escapeHtml(lang)}`,
  ];
  if (fin.alert === "booking" || fin.alert === "booking_update") lines.push(...bookingLines(conv.booking || {}));
  lines.push("");
  lines.push(`<b>Guest said:</b> “${escapeHtml(result.guest_message_en || fin.guestText)}”`);
  if (!isEnglish(lang) && fin.guestText && fin.guestText !== result.guest_message_en) {
    lines.push(`<i>Original:</i> “${escapeHtml(fin.guestText)}”`);
  }
  if (result.reply_en) lines.push(`<b>Assistant replied:</b> “${escapeHtml(result.reply_en)}”`);
  if (errorText) lines.push(`<b>Problem:</b> ${escapeHtml(errorText.slice(0, 300))}`);
  if (fin.lead) {
    const l = fin.lead;
    const stop = l.stopped ? " Their follow-up emails have stopped." : "";
    lines.push(
      `📧 <b>Came from your email guide:</b> ${escapeHtml(l.name || "no name")} · ${escapeHtml(l.email)} ` +
      `(signed up ${escapeHtml(manilaLongDay(l.createdAt))}, ${plural(l.clicks, "click")}).${stop}`,
    );
  }

  const row = [{ text: "Reply", callback_data: `r:${conv.code}` }];
  if (fin.alert === "booking" || fin.alert === "booking_update") {
    row.push({ text: "Confirm", callback_data: `c:${conv.code}` }, { text: "Decline", callback_data: `d:${conv.code}` });
  }
  const res = await sendMessage(env, owner.chatId, lines.join("\n"), buttons([row]));
  if (res.ok) await inn.linkTelegramMessage({ messageId: res.result.message_id, convId: conv.id, kind: "alert" });
}

async function replyToGuest(env, inn, chatId, conv, textEn, prefix) {
  await inn.setReplyTarget(null);
  let text = textEn;
  let note = "";
  if (!isEnglish(conv.language)) {
    if (await inn.ownerAiAllowed(Number(env.OWNER_AI_LIMIT) || 100)) {
      try {
        text = await translateForGuest(env, textEn, conv.language);
      } catch (err) {
        console.error("translate failed", err.message);
        note = " (translation failed, so it went in English)";
      }
    } else {
      note = " (daily AI limit reached, so it went in English)";
    }
  }
  await inn.addStaffMessage({ convId: conv.id, text, textEn });
  const lang = isEnglish(conv.language) || note ? "" : ` in ${escapeHtml(conv.language)}`;
  await sendMessage(env, chatId, `${prefix} ${escapeHtml(guestLabel(conv))}${lang}${note}:\n<i>${escapeHtml(text)}</i>`);
}

function confirmMessage(conv) {
  const b = conv.booking || {};
  const est = estimateStay(b.room, b.check_in, b.check_out);
  const name = b.guest_name ? `, ${b.guest_name}` : "";
  const stay = est
    ? `${est.room}, ${shortDate(b.check_in)} to ${shortDate(b.check_out)} ${(b.check_out || "").slice(0, 4)} (${est.nights} night${est.nights === 1 ? "" : "s"}), about ${peso(est.total)} in total`
    : [b.room, b.check_in && b.check_out ? `${b.check_in} to ${b.check_out}` : ""].filter(Boolean).join(", ");
  return `Good news${name}! Your booking is confirmed: ${stay}. We look forward to welcoming you to Lunhaw Garden! (This is a demo, so no real booking or payment happens.)`;
}

function declineMessage(conv) {
  const name = conv.booking?.guest_name ? ` ${conv.booking.guest_name}` : "";
  return `Sorry${name}, we're fully booked for those dates. Would other dates or another room work for you?`;
}

async function onCallback(env, inn, owner, cq) {
  const chatId = cq.message?.chat?.id;
  if (!owner || owner.chatId !== chatId) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Not allowed" });
    return;
  }
  const [action, code] = String(cq.data || "").split(":");
  if (action === "e") return promptLeadEmail(env, inn, chatId, cq, code);
  if (action === "s" || action === "q") return onDraftChoice(env, inn, owner, chatId, cq, action, code);
  const conv = await inn.conversationByCode(code);
  if (!conv) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "I can't find that chat any more." });
    return;
  }
  if (action === "r") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    const translateNote = isEnglish(conv.language) ? "" : ` I'll translate it into ${escapeHtml(conv.language)}.`;
    const res = await sendMessage(env, chatId, `✍️ Type your reply to <b>${escapeHtml(guestLabel(conv))}</b>.${translateNote}`, {
      reply_markup: { force_reply: true, input_field_placeholder: `Reply to ${conv.guestName || "the guest"}` },
    });
    if (res.ok) await inn.linkTelegramMessage({ messageId: res.result.message_id, convId: conv.id, kind: "prompt" });
    await inn.setReplyTarget({ kind: "guest", id: conv.id });
    return;
  }
  if (action === "c" || action === "d") {
    if (conv.bookingStatus === "confirmed" || conv.bookingStatus === "declined") {
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: `This booking was already ${conv.bookingStatus}.` });
      return;
    }
    const confirmed = action === "c";
    await inn.setBookingStatus({ convId: conv.id, status: confirmed ? "confirmed" : "declined" });
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: confirmed ? "Confirmed. Telling the guest…" : "Declined. Telling the guest…" });
    await tg(env, "editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: cq.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: confirmed ? "✅ Confirmed · Reply" : "❌ Declined · Reply", callback_data: `r:${conv.code}` }]] },
    });
    await replyToGuest(env, inn, chatId, conv, confirmed ? confirmMessage(conv) : declineMessage(conv), confirmed ? "✅ Confirmed. Sent to" : "❌ Declined. Sent to");
    return;
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
}

// ---------- email list ----------

// Sent when an email reader taps the offer or has clicked 3 links.
export async function sendHotLeadAlert(env, lead, key, step) {
  const inn = getInn(env);
  const owner = await inn.owner();
  if (!owner || !lead) return;
  const label = LINKS[key]?.label || "a link";
  const where = step >= 0 && step < STEP_COUNT ? `email ${step + 1} of ${STEP_COUNT}` : "your personal email";
  const did = LINKS[key]?.hot
    ? `Tapped “${label}” in ${where} (the GARDEN3 free-pickup offer)`
    : `Has clicked ${plural(lead.clicks, "link")} in your emails (latest: “${label}” in ${where})`;
  const lines = [
    `🔥 <b>HOT LEAD</b> · ${manilaTime(Date.now())}`,
    `<b>Who:</b> ${escapeHtml(lead.name || "no name given")} · ${escapeHtml(lead.email)}`,
    `<b>Did:</b> ${escapeHtml(did)}`,
    `<b>So far:</b> signed up ${escapeHtml(manilaLongDay(lead.createdAt))} · ${lead.sent} of ${lead.steps} emails sent · ` +
      `${plural(lead.clicks, "click")}${lead.demo ? " · demo speed" : ""}`,
    "",
    "<i>A short personal note now could turn this into a booking. Tap Email them, or reply to this message.</i>",
  ];
  const res = await sendMessage(env, owner.chatId, lines.join("\n"), buttons([[{ text: "✉️ Email them", callback_data: `e:${lead.ref}` }]]));
  if (res.ok) await inn.linkTelegramMessage({ messageId: res.result.message_id, convId: `lead:${lead.ref}`, kind: "email" });
}

async function promptLeadEmail(env, inn, chatId, cq, ref) {
  const lead = await inn.leadByRef(ref);
  if (!lead) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "I can't find that sign-up any more." });
    return;
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const who = escapeHtml(lead.name || lead.email);
  if (!["active", "completed", "kept", "booked"].includes(lead.status)) {
    await sendMessage(env, chatId, `${who} ${escapeHtml(CANT_EMAIL[lead.status] || "can't be emailed")}, so I can't email them.`);
    return;
  }
  const res = await sendMessage(
    env, chatId,
    `✍️ Type a short email to <b>${who}</b> (${escapeHtml(lead.email)}). I'll send it from Lunhaw Garden, with an unsubscribe link.`,
    { reply_markup: { force_reply: true, input_field_placeholder: `Email to ${lead.name || "the guest"}` } },
  );
  if (res.ok) await inn.linkTelegramMessage({ messageId: res.result.message_id, convId: `lead:${lead.ref}`, kind: "email" });
  await inn.setReplyTarget({ kind: "email", id: lead.ref });
}

// Why someone on the list can't get a personal email.
const CANT_EMAIL = {
  pending: "hasn't confirmed their email yet",
  unsubscribed: "unsubscribed",
  bounced: "has an address that bounced",
  complained: "marked one of your emails as spam",
  invalid: "has an invalid address",
  paused: "is paused because Resend is in test mode",
};

const NOTE_ERRORS = {
  missing: "I can't find that sign-up any more.",
  not_ready: "email isn't set up yet. Add the RESEND_API_KEY secret in Cloudflare.",
  demo_full: "today's email limit is used up. Try again tomorrow.",
  test_mode: "Resend is in test mode, so it can only email your own address. Connect a domain in Resend to email guests.",
  auth: "Resend didn't accept the API key. Check RESEND_API_KEY in Cloudflare.",
  config: "Resend refused the sender address. Check EMAIL_FROM and your domain in Resend.",
  invalid: "Resend says the address isn't valid.",
  rate: "Resend is busy. Try again in a minute.",
};

async function emailLead(env, inn, chatId, ref, text, owner, messageId) {
  await inn.setReplyTarget(null);
  const out = await inn.ownerNote({ ref, text, ownerName: owner.name || "", messageId });
  if (out.ok) {
    return sendMessage(env, chatId, `✅ Emailed ${escapeHtml(out.name || out.email)} (${escapeHtml(out.email)}):\n<i>${escapeHtml(text)}</i>`);
  }
  const who = out.name || out.email || "this person";
  const why = NOTE_ERRORS[out.error] ||
    (CANT_EMAIL[out.error] ? `${who} ${CANT_EMAIL[out.error]}.` : "sending failed. Try again in a few minutes.");
  return sendMessage(env, chatId, `❌ Not sent: ${escapeHtml(why)}`);
}

async function sendLeads(env, inn, chatId) {
  const d = await inn.leads();
  const s = d.byStatus;
  const total = Object.values(s).reduce((a, b) => a + b, 0);
  const page = d.origin ? `${d.origin}/guide` : "/guide";
  if (!total) return sendMessage(env, chatId, `📧 No email sign-ups yet. Share your guide page: ${escapeHtml(page)}`);
  const lines = [`📧 <b>EMAIL GUIDE</b> · ${manilaLongDay(Date.now())}`];
  lines.push(
    `<b>Sign-ups:</b> ${total} · in the series ${s.active || 0} · finished ${(s.completed || 0) + (s.kept || 0)} · booked ${s.booked || 0}`,
  );
  const other = [];
  if (s.pending) other.push(`waiting to confirm ${s.pending}`);
  if (s.unsubscribed) other.push(`unsubscribed ${s.unsubscribed}`);
  const bad = (s.bounced || 0) + (s.complained || 0) + (s.invalid || 0);
  if (bad) other.push(`bounced or spam ${bad}`);
  if (other.length) lines.push(other.join(" · "));
  lines.push(`<b>Emails sent today:</b> ${d.sentToday} of ${d.limit}`);
  lines.push("<b>Latest:</b>");
  for (const l of d.latest) {
    const clicks = l.clicks ? ` · ${plural(l.clicks, "click")}` : "";
    lines.push(`• ${escapeHtml(l.name || "no name")} · ${escapeHtml(l.email)} · ${escapeHtml(leadProgress(l))}${clicks}${l.hot ? " 🔥" : ""}`);
  }
  if (d.origin) lines.push(`<i>Full list and stats: ${escapeHtml(d.origin)}/admin</i>`);
  return sendMessage(env, chatId, lines.join("\n"));
}

async function askAnything(env, inn, chatId, question) {
  if (!(await inn.ownerAiAllowed(Number(env.OWNER_AI_LIMIT) || 100))) {
    await sendMessage(env, chatId, "I've reached today's limit for questions. Try again tomorrow.");
    return;
  }
  await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
  // The helper also reads the info sheet, so it can answer even before any guest has chatted.
  const records = await inn.records({ since: Date.now() - 7 * DAY, maxChars: 40000 });
  try {
    const answer = await answerOwner(env, question, records, KNOWLEDGE);
    await sendMessage(env, chatId, ownerHtml(answer || "I couldn't find an answer in the chats."));
  } catch (err) {
    console.error("owner question failed", err.message);
    await sendMessage(env, chatId, `Sorry, I couldn't answer that right now. (${escapeHtml(err.message.slice(0, 200))})`);
  }
}

export async function handleTelegramUpdate(env, update) {
  const inn = getInn(env);
  const owner = await inn.owner();
  if (update.callback_query) return onCallback(env, inn, owner, update.callback_query);

  const msg = update.message;
  if (!msg?.chat || msg.chat.type !== "private") return;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  const start = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?/);
  if (start) {
    if (start[1]) {
      const claimed = await inn.claimOwner({ token: start[1], chatId, name: msg.from?.first_name });
      if (claimed.ok) {
        await sendMessage(env, chatId, `✅ <b>Linked!</b> You're now the owner of the Lunhaw Garden assistant.\n\n${HELP}`);
        return;
      }
    }
    await sendMessage(env, chatId, owner?.chatId === chatId ? HELP : PRIVATE);
    return;
  }
  if (!owner || owner.chatId !== chatId) {
    await sendMessage(env, chatId, PRIVATE);
    return;
  }
  if (!text) {
    await sendMessage(env, chatId, "I can only read text messages for now.");
    return;
  }

  // A reply to an alert or to a "Type your reply" prompt goes to that guest.
  if (msg.reply_to_message) {
    const link = await inn.findTelegramLink(msg.reply_to_message.message_id);
    // ...or, for a hot-lead alert or an "email them" prompt, becomes an email to that reader.
    if (link?.kind === "email" && link.conv_id.startsWith("lead:")) {
      return emailLead(env, inn, chatId, link.conv_id.slice(5), text, owner, msg.message_id);
    }
    if (link) {
      const conv = await inn.conversationById(link.conv_id);
      if (conv) return replyToGuest(env, inn, chatId, conv, text, "✅ Sent to");
    }
  }
  // "#K7Q2 your message" also replies to that guest.
  const byCode = text.match(/^#([A-Za-z0-9]{4})\s+([\s\S]+)/);
  if (byCode) {
    const conv = await inn.conversationByCode(byCode[1]);
    if (conv) return replyToGuest(env, inn, chatId, conv, byCode[2].trim(), "✅ Sent to");
  }
  if (/^\/summary\b/.test(text)) return sendSummary(env, "today");
  if (/^\/leads\b/.test(text)) return sendLeads(env, inn, chatId);
  if (/^\/help\b/.test(text)) return sendMessage(env, chatId, HELP);
  // The owner tapped Reply (or Email them), but their Telegram app didn't attach this message as a reply.
  const target = await inn.replyTarget();
  if (target) return confirmDraft(env, inn, chatId, target, text, msg.message_id);
  return askAnything(env, inn, chatId, text);
}

// Ask before sending: the message is probably for the guest the owner just tapped Reply on,
// but it might be a question for me instead.
async function confirmDraft(env, inn, chatId, target, text, messageId) {
  let title;
  let sendLabel;
  if (target.kind === "email") {
    const lead = await inn.leadByRef(target.id);
    if (!lead) return askAnything(env, inn, chatId, text);
    const who = lead.name || lead.email;
    title = `Email this to <b>${escapeHtml(who)}</b>?`;
    sendLabel = `✉️ Email ${who}`;
  } else {
    const conv = await inn.conversationById(target.id);
    if (!conv) return askAnything(env, inn, chatId, text);
    const translateNote = isEnglish(conv.language) ? "" : ` I'll translate it into ${escapeHtml(conv.language)}.`;
    title = `Send this to <b>${escapeHtml(guestLabel(conv))}</b>?${translateNote}`;
    sendLabel = `✅ Send to ${conv.guestName || "the guest"}`;
  }
  const nonce = await inn.saveReplyDraft({ kind: target.kind, id: target.id, text, messageId });
  const preview = text.length > 700 ? text.slice(0, 700) + "…" : text;
  await sendMessage(env, chatId, `${title}\n<i>${escapeHtml(preview)}</i>`, buttons([[
    { text: sendLabel.slice(0, 40), callback_data: `s:${nonce}` },
    { text: "No, it's a question", callback_data: `q:${nonce}` },
  ]]));
}

async function onDraftChoice(env, inn, owner, chatId, cq, action, nonce) {
  const draft = await inn.takeReplyDraft(nonce);
  if (!draft) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "This draft has expired. Tap Reply on the alert and send it again." });
    return;
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  // Take the buttons off, so the same draft can't be sent twice.
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (action === "q") {
    await inn.setReplyTarget(null);
    return askAnything(env, inn, chatId, draft.text);
  }
  if (draft.kind === "email") return emailLead(env, inn, chatId, draft.id, draft.text, owner, draft.messageId);
  const conv = await inn.conversationById(draft.id);
  if (!conv) return sendMessage(env, chatId, "I can't find that chat any more, so nothing was sent.");
  return replyToGuest(env, inn, chatId, conv, draft.text, "✅ Sent to");
}

function joinCounts(obj) {
  return Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
}

// mode "daily" = last 24 hours (sent at 9 pm); mode "today" = since midnight (the /summary command).
export async function sendSummary(env, mode) {
  const inn = getInn(env);
  const owner = await inn.owner();
  if (!owner) return;
  const now = Date.now();
  const since = mode === "daily" ? now - DAY : manilaMidnight(now);
  const s = await inn.stats({ since, until: now });
  const title = mode === "daily"
    ? `📋 <b>DAILY SUMMARY</b> · ${manilaLongDay(now)}`
    : `📋 <b>TODAY SO FAR</b> · ${manilaLongDay(now)}, ${manilaTime(now)}`;
  const lines = [title];
  if (!s.chats) {
    lines.push(mode === "daily" ? "No guest chats in the last 24 hours." : "No guest chats yet today.");
  } else {
    lines.push(`<b>Chats:</b> ${s.chats} (${escapeHtml(joinCounts(s.languages))})`);
    if (s.bookings.length) {
      const by = { requested: 0, confirmed: 0, declined: 0 };
      for (const b of s.bookings) by[b.booking_status] = (by[b.booking_status] || 0) + 1;
      const parts = [];
      if (by.confirmed) parts.push(`${by.confirmed} confirmed`);
      if (by.declined) parts.push(`${by.declined} declined`);
      if (by.requested) parts.push(`${by.requested} waiting for you`);
      lines.push(`<b>Booking requests:</b> ${s.bookings.length} (${parts.join(", ")})`);
    } else {
      lines.push("<b>Booking requests:</b> none");
    }
    if (s.topics.length) lines.push(`<b>Top questions:</b> ${escapeHtml(s.topics.map((t) => `${t.topic} (${t.n})`).join(", "))}`);
    if (s.unanswered.length) {
      lines.push("<b>Not answered:</b>");
      for (const u of s.unanswered) lines.push(`• “${escapeHtml(u.q)}” (${u.guests} guest${u.guests === 1 ? "" : "s"})`);
      lines.push("<i>Add these answers to the info sheet so the assistant can answer next time.</i>");
    }
  }
  const e = await inn.emailStats({ since, until: now });
  if (e.signups || e.sent || e.clicks || e.unsubscribed || e.bounced) {
    const parts = [plural(e.signups, "sign-up")];
    if (e.confirmed) parts.push(`${e.confirmed} confirmed`);
    parts.push(`${plural(e.sent, "email")} sent`);
    if (e.clicks) parts.push(plural(e.clicks, "click"));
    if (e.hot) parts.push(`${plural(e.hot, "hot lead")} 🔥`);
    if (e.booked) parts.push(`${plural(e.booked, "booking request")} from email`);
    if (e.unsubscribed) parts.push(`${e.unsubscribed} unsubscribed`);
    if (e.bounced) parts.push(`${e.bounced} bounced or spam`);
    lines.push(`<b>Email guide:</b> ${parts.join(", ")}`);
  }
  if (s.waiting.length) {
    lines.push("<b>Waiting for you:</b>");
    for (const w of s.waiting) {
      const who = w.guest_name ? `${w.guest_name} (#${w.code})` : `Guest #${w.code}`;
      lines.push(`• ${escapeHtml(who)}, ${escapeHtml(WAITING_REASON[w.last_alert_type] || "needs a reply")}`);
    }
    lines.push("<i>Reply with #CODE and your message, e.g. “#" + escapeHtml(s.waiting[0].code) + " Hi! …”</i>");
  }
  await sendMessage(env, owner.chatId, lines.join("\n"));
}

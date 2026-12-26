// Fake Claude answers for local tests (only used when MOCK=1). Never active in production.

function lastUserText(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1];
  return last ? String(last.content) : "";
}

function toolAnswer(input) {
  return {
    content: [{ type: "tool_use", id: "mock", name: "respond", input }],
    usage: { input_tokens: 50, output_tokens: 60, cache_read_input_tokens: 8000 },
  };
}

function textAnswer(text) {
  return { content: [{ type: "text", text }], usage: { input_tokens: 40, output_tokens: 30 } };
}

export function mockClaude(body) {
  // Like the real API for current models: sampling settings are rejected.
  if ("temperature" in body || "top_p" in body || "top_k" in body) {
    throw new Error('Claude API 400: {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}');
  }
  const system = Array.isArray(body.system) ? body.system.map((b) => b.text).join("\n") : String(body.system || "");
  const text = lastUserText(body);
  const lastLine = text.split("\n").pop();

  if (system.startsWith("You translate")) {
    const lang = (system.match(/into ([A-Za-z]+)\./) || [])[1] || "?";
    // Like the slip seen live: a Chinese word inside a Korean translation, fixed on the second try.
    if (/HANTEST/.test(text) && !/last try had Chinese/.test(system)) return textAnswer(`[${lang}] 항공편 编号 ${text}`);
    return textAnswer(`[${lang}] ${text}`);
  }
  if (system.startsWith("You help the owner")) {
    if (/BOLDTEST/.test(text)) return textAnswer("Here's my check:\n- **Price:** ₱3,200 matches the info sheet.\n* **Cake:** not in the sheet <yet>.");
    const records = (system.split("CHAT RECORDS")[1] || "").trim();
    const chats = (records.match(/^Chat #/gm) || []).length;
    const sheet = /INFO SHEET[\s\S]*Pool View Double/.test(system) ? " and the info sheet" : "";
    return textAnswer(`Mock answer to "${text}". I can see ${chats} chat(s) in the records${sheet}.`);
  }

  const korean = /[\uac00-\ud7a3]/.test(lastLine);
  const base = {
    language: korean ? "Korean" : "English",
    guest_message_en: korean ? "(translated) " + lastLine : lastLine,
    topic: "other",
    intent: "question",
    answered_from_sheet: true,
    booking_ready: false,
  };
  if (/BOOKNOW/.test(lastLine)) {
    return toolAnswer({
      ...base,
      reply: "Thank you, Ji-woo! Our team will confirm by message within 1 hour, or by 8 am if it's after 10 pm.",
      reply_en: "Thank you, Ji-woo! Our team will confirm by message within 1 hour, or by 8 am if it's after 10 pm.",
      topic: "booking",
      intent: "booking",
      booking: {
        guest_name: "Ji-woo",
        check_in: "2027-01-15",
        check_out: "2027-01-18",
        room: "Pool View Double",
        guests: "2 adults",
        arrival: "Flight lands 11:05 pm, wants airport pickup",
        contact: "This chat",
      },
      booking_ready: true,
    });
  }
  if (/book/i.test(lastLine)) {
    return toolAnswer({ ...base, reply: "Happy to help! What dates and which room?", reply_en: "Happy to help! What dates and which room?", topic: "booking", intent: "booking" });
  }
  if (/person|human/i.test(lastLine)) {
    return toolAnswer({ ...base, reply: "Of course, a team member will reply here soon.", reply_en: "Of course, a team member will reply here soon.", intent: "human_requested" });
  }
  if (/cake/i.test(lastLine)) {
    return toolAnswer({ ...base, reply: "I don't have that information, so I've passed your question to the team.", reply_en: "I don't have that information, so I've passed your question to the team.", answered_from_sheet: false, topic: "food and drink" });
  }
  if (/FAIL/.test(lastLine)) {
    throw new Error("Mock Claude failure");
  }
  if (korean) {
    return toolAnswer({ ...base, reply: "체크인은 오후 2시부터입니다.", reply_en: "Check-in is from 2 pm.", topic: "check-in and check-out" });
  }
  return toolAnswer({ ...base, reply: "Our garden pool is open from 7 am to 9 pm.", reply_en: "Our garden pool is open from 7 am to 9 pm.", topic: "pool and facilities" });
}

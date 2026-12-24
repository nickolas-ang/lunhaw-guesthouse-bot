(() => {
  const STORE_KEY = "lunhaw-session";
  const LEAD_KEY = "lunhaw-lead"; // set when the guest arrived from one of our emails (see lead.js)
  const WELCOME = "Hi! I'm the Lunhaw Garden assistant. Ask me about rooms, prices, airport pickup, island hopping or a booking, in any language.\n\nOur team can read this chat so we can follow up with you.";

  const log = document.querySelector(".log");
  const form = document.querySelector(".composer");
  const input = form.querySelector("textarea");
  const sendBtn = form.querySelector("button");
  const chips = document.querySelector(".chips");

  let session = loadSession();
  let lastId = 0;
  let busy = false;
  let pollTimer = null;
  let pollUntil = 0;
  let pollStarted = 0;

  function makeSession() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  function loadSession() {
    try {
      const saved = localStorage.getItem(STORE_KEY);
      if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    } catch (e) { /* storage can be blocked; a fresh chat is fine */ }
    const fresh = makeSession();
    saveSession(fresh);
    return fresh;
  }
  function saveSession(value) {
    try { localStorage.setItem(STORE_KEY, value); } catch (e) { /* ignore */ }
  }
  function getLead() {
    try {
      const v = localStorage.getItem(LEAD_KEY);
      return v && /^[A-Za-z0-9]{10}$/.test(v) ? v : null;
    } catch (e) { return null; }
  }

  // Links from our emails look like /?lead=ABC&ask=Can you book... : remember the reader, prefill their question.
  let askPrefill = "";
  try {
    const url = new URL(location.href);
    const lead = url.searchParams.get("lead");
    if (lead && /^[A-Za-z0-9]{10}$/.test(lead)) localStorage.setItem(LEAD_KEY, lead);
    askPrefill = (url.searchParams.get("ask") || "").slice(0, 300);
    if (lead || askPrefill) history.replaceState(null, "", url.pathname + url.hash);
  } catch (e) { /* storage can be blocked; nothing breaks */ }

  function add(role, text) {
    const el = document.createElement("div");
    el.className = "msg " + role;
    if (role === "staff") {
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = "Lunhaw Garden team";
      el.appendChild(who);
    }
    el.appendChild(document.createTextNode(text));
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function showTyping() {
    const el = document.createElement("div");
    el.className = "typing";
    el.setAttribute("aria-label", "The assistant is typing");
    el.innerHTML = "<span></span><span></span><span></span>";
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function setBusy(value) {
    busy = value;
    sendBtn.disabled = value;
    chips.querySelectorAll("button").forEach((b) => (b.disabled = value));
  }

  async function loadHistory() {
    log.textContent = "";
    add("bot", WELCOME);
    try {
      const res = await fetch("/api/history?session=" + session);
      const data = await res.json();
      for (const m of data.messages || []) {
        add(m.role === "guest" ? "guest" : m.role === "staff" ? "staff" : "bot", m.text);
        lastId = Math.max(lastId, m.id);
      }
      if (data.waiting || data.handedOver) startPolling();
    } catch (e) { /* offline: the welcome message is enough */ }
  }

  async function send(text) {
    text = text.trim();
    if (!text || busy) return;
    setBusy(true);
    add("guest", text);
    input.value = "";
    autosize();
    const typing = showTyping();
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session, text, lead: getLead() }),
      });
      const data = await res.json();
      typing.remove();
      add(data.limited ? "notice" : "bot", data.reply || "Sorry, something went wrong. Please try again.");
      if (data.waiting) startPolling();
    } catch (e) {
      typing.remove();
      add("notice", "Couldn't reach the assistant. Check your connection and try again.");
    }
    setBusy(false);
    input.focus();
  }

  // After a hand-over, check for the team's reply: every 4 s at first, then every 15 s, for up to 30 minutes.
  function startPolling() {
    pollStarted = Date.now();
    pollUntil = Date.now() + 30 * 60000;
    schedule(4000);
  }
  function schedule(ms) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, ms);
  }
  async function poll() {
    if (Date.now() > pollUntil) return;
    if (document.hidden) return schedule(15000);
    try {
      const res = await fetch(`/api/updates?session=${session}&after=${lastId}`);
      const data = await res.json();
      for (const m of data.messages || []) {
        if (m.id <= lastId) continue;
        add("staff", m.text);
        lastId = m.id;
        pollUntil = Math.max(pollUntil, Date.now() + 15 * 60000);
      }
    } catch (e) { /* try again later */ }
    schedule(Date.now() - pollStarted < 3 * 60000 ? 4000 : 15000);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() < pollUntil) schedule(500);
  });

  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    send(input.value);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send(input.value);
    }
  });
  input.addEventListener("input", autosize);
  chips.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) send(b.textContent);
  });
  document.querySelector(".new-chat").addEventListener("click", () => {
    clearTimeout(pollTimer);
    pollUntil = 0;
    lastId = 0;
    session = makeSession();
    saveSession(session);
    log.textContent = "";
    add("bot", WELCOME);
    input.focus();
  });

  loadHistory();
  if (askPrefill) {
    input.value = askPrefill;
    autosize();
    input.focus();
  }
})();

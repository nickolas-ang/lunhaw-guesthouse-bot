(() => {
  const form = document.querySelector(".signup");
  const done = document.querySelector(".signup-done");
  const msg = form.querySelector(".form-msg");
  const button = form.querySelector('button[type="submit"]');
  const testNote = form.querySelector(".test-note");
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Is email switched on? (and is it still in Resend's test mode?)
  fetch("/api/email/status")
    .then((r) => r.json())
    .then((s) => {
      if (s.demoMinutes) {
        const text = s.demoMinutes + (s.demoMinutes === 1 ? " minute" : " minutes");
        document.querySelectorAll(".demo-time").forEach((el) => (el.textContent = text));
      }
      if (!s.ready) {
        button.disabled = true;
        show("Email sign-up isn't switched on yet. Please check back soon.", true);
      } else if (s.testMode) {
        testNote.hidden = false;
      }
    })
    .catch(() => { /* the form still works; the server answers for itself */ });

  function show(text, isError) {
    msg.textContent = text;
    msg.classList.toggle("error", Boolean(isError));
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const email = String(data.get("email") || "").trim();
    if (!EMAIL_RE.test(email)) {
      show("Please check your email address.", true);
      form.querySelector('[name="email"]').focus();
      return;
    }
    if (!data.get("consent")) {
      show("Please tick the box so we can send you the guide.", true);
      return;
    }
    button.disabled = true;
    button.textContent = "Sending…";
    show("");
    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: String(data.get("name") || "").trim(),
          email,
          speed: data.get("speed") === "real" ? "real" : "demo",
          consent: true,
          website: String(data.get("website") || ""),
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (out.ok) {
        done.querySelector(".done-msg").textContent = out.message;
        done.querySelector(".done-email").textContent = email;
        form.hidden = true;
        done.hidden = false;
        done.focus();
      } else {
        show(out.message || "Something went wrong. Please try again.", true);
      }
    } catch (err) {
      show("Couldn't reach the server. Check your connection and try again.", true);
    }
    button.disabled = false;
    button.textContent = "Send me the guide";
  });

  done.querySelector(".again").addEventListener("click", () => {
    done.hidden = true;
    form.hidden = false;
    form.reset();
    show("");
    form.querySelector('[name="email"]').focus();
  });
})();

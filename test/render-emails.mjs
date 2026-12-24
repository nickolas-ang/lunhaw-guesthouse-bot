// Writes every email as an HTML file to shots/emails/ so you can open them in a browser: node test/render-emails.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { STEPS, STEP_COUNT, REAL_DAYS, stepEmail, confirmEmail, noteEmail } from "../src/email/sequence.js";
import { renderEmail } from "../src/email/templates.js";

const origin = "https://lunhaw-guesthouse-bot.example.workers.dev";
const host = origin.replace("https://", "");
const out = new URL("../shots/emails/", import.meta.url);
mkdirSync(out, { recursive: true });
const footer = { kind: "marketing", host, unsubscribeUrl: `${origin}/u/TOKEN` };
const save = (name, { html, text }) => {
  writeFileSync(new URL(`${name}.html`, out), html);
  writeFileSync(new URL(`${name}.txt`, out), text);
};

save("0-confirm", renderEmail({ ...confirmEmail({ name: "Ji-woo", confirmUrl: `${origin}/c/TOKEN` }), footer: { ...footer, kind: "transactional" } }));
for (let i = 0; i < STEP_COUNT; i++) {
  const content = stepEmail(i, {
    name: "Ji-woo", link: (k) => `${origin}/r/TOKEN/${i}/${k}`, keepUrl: `${origin}/k/TOKEN`, unsubscribeUrl: `${origin}/u/TOKEN`,
  });
  const banner = `Demo speed · email ${i + 1} of ${STEP_COUNT} · in real use it arrives ${i === 0 ? "right after sign-up" : `on day ${REAL_DAYS[i]}`}`;
  save(`${i + 1}-${STEPS[i].name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, renderEmail({ ...content, banner, footer }));
}
save("9-owner-note", renderEmail({
  ...noteEmail({ name: "Ji-woo", text: "Hi Ji-woo! Your free pickup is ready.\nShall I hold a Pool View Double for you?", ownerName: "Rattanak", link: (k) => `${origin}/r/TOKEN/8/${k}` }),
  footer,
}));
console.log("Wrote", STEP_COUNT + 2, "emails to shots/emails/");

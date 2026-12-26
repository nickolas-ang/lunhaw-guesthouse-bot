# Lunhaw Garden Guesthouse: AI guest assistant and email follow-up (demo)

An AI guest assistant and an automated email follow-up for a **made-up** guesthouse on Panglao Island, Philippines.

- **Guests** chat on a web page in any language. The assistant answers only from the guesthouse's info sheet and takes booking requests.
- **The owner** uses Telegram. They get an alert for bookings, guests asking for a person, complaints, emergencies and questions the sheet can't answer. They tap **Reply**, **Confirm** or **Decline**, and their English reply reaches the guest in the guest's language. If their Telegram app doesn't attach a message as a reply, the bot asks "Send this to Ji-woo?" before sending anything. They can ask about their chats or the info sheet at any time ("What did guests ask today?", or "Is this reply OK?"), and a summary arrives every evening at 9 pm (Philippine time).
- **Email follow-up:** visitors sign up for a free guide ("3 easy days in Bohol") and get 6 emails over 6 months, sent through **Resend**. Clicks are tracked, hot leads ping the owner on Telegram, bookings stop the emails, and a dashboard shows everything.

It runs on **Cloudflare Workers (free plan)**, uses **Claude Haiku** through the Claude API (prepaid credits), and sends email with **Resend** (free plan).

## What's in here

| Path | What it does |
|---|---|
| `src/knowledge.md` | The info sheet the assistant answers from. Edit this to change what it knows. |
| `src/rates.js` | Room prices, used for the price estimate in booking alerts. Keep in step with the sheet. |
| `src/prompts.js` | The assistant's rules (tone, language, bookings, hand-over, privacy). |
| `src/index.js` | Web routes: guest chat API, Telegram webhook, setup page, daily summary trigger. |
| `src/inn.js` | Storage: chats, owner link and usage limits, in one SQLite Durable Object. |
| `src/owner.js` | The owner's Telegram side: alerts, replies, confirm/decline, questions, summaries. |
| `src/claude.js` | Calls to the Claude API (the info sheet is cached to keep it cheap). |
| `src/email/sequence.js` | The 6 emails: their words, links and timing. Edit this to change the emails. |
| `src/email/templates.js` | Turns the emails into mobile-friendly HTML and plain text. |
| `src/email/resend.js` | Sending through Resend, with sensible handling of every Resend error. |
| `src/email/routes.js` | Sign-up, confirm, unsubscribe, "keep me posted", tracked links, Resend webhook. |
| `src/email/dashboard.js` | The owner's email dashboard at `/admin`. |
| `public/` | The guest pages: chat (`/`), guide sign-up (`/guide`) and the guide itself (`/bohol-3-days`). |
| `test/smoke.mjs` | End-to-end test with fake AI, fake Telegram and fake Resend (104 checks). |
| `test/schedule.test.mjs` | Checks the email timing, templates and webhook signatures (59 checks). |
| `test/render-emails.mjs` | Saves every email as HTML in `shots/emails/` to look at in a browser. |

## Put it online (one time)

You need: a Cloudflare account, a GitHub repo with this code, a Claude API key, a Telegram bot token from @BotFather, and an admin password you make up.

1. **Deploy.** In the Cloudflare dashboard, go to **Workers & Pages → Create application → Import a repository**. Pick this repo and select **Save and Deploy**. Leave the build command empty; the deploy command stays `npx wrangler deploy`. If Cloudflare asks you to choose a `workers.dev` subdomain, pick any name.
2. **Add 3 secrets.** Open the new Worker → **Settings → Variables and Secrets → Add**. Choose type **Secret** for each:
   - `ANTHROPIC_API_KEY`: your Claude API key
   - `TELEGRAM_BOT_TOKEN`: the token from @BotFather
   - `ADMIN_KEY`: your admin password
3. **Run setup.** Open `https://<your-worker>.workers.dev/setup`, enter the admin password, and check that all items are ticked.
4. **Link Telegram.** On the setup page, tap **Open Telegram and link**, then **Start** in Telegram. The bot replies "Linked!".
5. **Test.** Open `https://<your-worker>.workers.dev/` and chat as a guest. Try a booking, then check Telegram.

Every push to the repo deploys automatically.

## Email follow-up (Resend)

**What happens:** a visitor signs up at `/guide` → gets a confirmation email (double opt-in) → after confirming, gets 6 emails:

| # | When | Subject |
|---|---|---|
| 1 | Right after confirming | Your guide: 3 easy days in Bohol |
| 2 | Day 2, 9 am Philippine time | The 6 am secret most visitors miss |
| 3 | Day 7 | What a day at Lunhaw Garden looks like |
| 4 | Day 30 | A free airport pickup, on us (code GARDEN3) |
| 5 | Day 90 | When the Chocolate Hills turn brown |
| 6 | Day 180 | Still dreaming of Bohol? (stay on the list, or stop) |

Visitors can pick **demo speed**, which sends all 6 within 10 minutes, so a client can see the whole series.

- **The scheduler** is the Durable Object's alarm: it wakes up when the next email is due, so 6-month gaps are no problem (Resend's own scheduling stops at 30 days).
- **Tracked links** (`/r/...`) count clicks and open the chat with a question ready. Tapping the offer, or clicking 3 links, sends the owner a 🔥 **hot-lead alert** on Telegram with an **Email them** button.
- **Bookings stop the emails:** a reader who books in the chat is marked "booked", and the booking alert says they came from the email guide.
- **Rules:** one-tap unsubscribe in every email plus `List-Unsubscribe` one-click headers (Gmail and Apple Mail show an Unsubscribe button), bounces and spam reports stop all email to that address, unconfirmed sign-ups are deleted after 7 days, and no more than `EMAIL_DAILY_LIMIT` emails go out a day.
- **Telegram:** `/leads` lists sign-ups; the 9 pm summary includes email numbers.
- **Dashboard:** `/admin` (the ADMIN_KEY password) shows the funnel per email, upcoming sends, recent activity and everyone on the list, with a CSV export.

**Switch it on:**

1. Make a free account at [resend.com](https://resend.com). Write down the email you sign up with.
2. In Resend: **API Keys → Create API key**, name it `lunhaw-emails`, permission **Sending access**. Copy the key (it starts with `re_`).
3. In Cloudflare: your Worker → **Settings → Variables and Secrets → Add**, type **Secret**, name `RESEND_API_KEY`, paste the key, then **Deploy**.
4. Run `/setup` again: it should say "Resend key works". Then sign up at `/guide` **with your Resend account email**.

**Test mode:** until you add your own domain in Resend, emails come from `onboarding@resend.dev` and Resend only delivers them to your own Resend account address. To email anyone, verify a domain in Resend (Domains → Add domain, then add the DNS records it shows) and set `EMAIL_FROM` in `wrangler.jsonc`, e.g. `"Lunhaw Garden <hello@yourdomain.com>"`.

**Optional, delivery reports:** in Resend, **Webhooks → Add endpoint** `https://<your-worker>.workers.dev/resend/webhook` with the email events (delivered, bounced, complained, opened), then save its signing secret (starts with `whsec_`) as the `RESEND_WEBHOOK_SECRET` secret. Bounces and spam reports then stop emails to that address automatically.

**Email settings** (`vars` in `wrangler.jsonc`): `EMAIL_FROM`, `EMAIL_REPLY_TO`, `EMAIL_DAILY_LIMIT` (90; Resend's free plan allows 100 a day), `DEMO_STEP_SECONDS` (`0,60,120,240,420,600`), `SIGNUP_HOURLY_LIMIT` (sign-ups per visitor per hour, 5). Without `RESEND_API_KEY` the sign-up page politely says email isn't switched on yet.

## Change things later

- **What the assistant knows:** edit `src/knowledge.md` (and `src/rates.js` if prices change), then commit.
- **Limits:** edit `vars` in `wrangler.jsonc`:
  - `DAILY_AI_LIMIT`: guest messages per day for the whole site (default 400)
  - `IP_HOURLY_LIMIT`: messages per visitor per hour (30)
  - `CHAT_MESSAGE_LIMIT`: messages per chat (40)
  - `OWNER_AI_LIMIT`: owner questions and translations per day (100)
- **Model:** `MODEL` in `wrangler.jsonc` (default `claude-haiku-5-5`). Current Claude models reject `temperature`, `top_p` and `top_k`, so the code doesn't send them; tone comes from the prompt in `src/prompts.js`.
- **Summary time:** `triggers.crons` in `wrangler.jsonc`. The time is in UTC: `0 13 * * *` is 9 pm in the Philippines.

## Costs and safety

- Cloudflare: free plan (Workers, Durable Objects with SQLite, cron triggers).
- Claude API: prepaid credits. With auto-reload off, the bot can never spend more than the credit you bought. Each guest message reuses the cached info sheet, so it costs a fraction of a cent.
- Resend: free plan (3,000 emails a month, 100 a day). The daily limit in `wrangler.jsonc` keeps the demo under it.
- Secrets live only in Cloudflare, never in this repo.
- Guests are told the chat is read by the team, and every page and email says the guesthouse is fictional.

## Test on your computer

```bash
npm install
# .dev.vars (not committed): MOCK=1, ADMIN_KEY=test-admin-key-123, TELEGRAM_BOT_TOKEN=dummy, ANTHROPIC_API_KEY=dummy,
#   IP_HOURLY_LIMIT=1000, CHAT_MESSAGE_LIMIT=12, RESEND_API_KEY=re_Test1234_abcdefghijklmnopqrstuvwx, DEMO_STEP_SECONDS=0,1,2,3,4,5,
#   RESEND_WEBHOOK_SECRET=whsec_dGVzdC13ZWJob29rLXNlY3JldC0xMjM0NTY3OA==, EMAIL_DAILY_LIMIT=500, SIGNUP_HOURLY_LIMIT=100
npx wrangler dev --test-scheduled
node test/smoke.mjs
node test/schedule.test.mjs
```

With `MOCK=1` the AI, Telegram and Resend are faked, so tests cost nothing and send nothing.

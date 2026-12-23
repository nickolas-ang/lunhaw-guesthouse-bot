# Lunhaw Garden Guesthouse: AI guest assistant (demo)

An AI guest assistant for a **made-up** guesthouse on Panglao Island, Philippines.

- **Guests** chat on a web page in any language. The assistant answers only from the guesthouse's info sheet and takes booking requests.
- **The owner** uses Telegram. They get an alert for bookings, guests asking for a person, complaints, emergencies and questions the sheet can't answer. They tap **Reply**, **Confirm** or **Decline**, and their English reply reaches the guest in the guest's language. They can ask "What did guests ask today?" at any time, and a summary arrives every evening at 9 pm (Philippine time).

It runs on **Cloudflare Workers (free plan)** and uses **Claude Haiku** through the Claude API (prepaid credits).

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
| `public/` | The guest web page. |
| `test/smoke.mjs` | End-to-end test with fake AI and fake Telegram (34 checks). |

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
- Secrets live only in Cloudflare, never in this repo.
- Guests are told the chat is read by the team, and the page says the guesthouse is fictional.

## Test on your computer

```bash
npm install
# .dev.vars (not committed): MOCK=1, ADMIN_KEY=test-admin-key-123, TELEGRAM_BOT_TOKEN=dummy, ANTHROPIC_API_KEY=dummy, IP_HOURLY_LIMIT=1000, CHAT_MESSAGE_LIMIT=12
npx wrangler dev --test-scheduled
node test/smoke.mjs
```

With `MOCK=1` the AI and Telegram are faked, so tests cost nothing and send nothing.

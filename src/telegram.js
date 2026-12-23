// Telegram Bot API helpers. In local tests (MOCK=1) messages are saved instead of sent.
import { getInn, cleanSecret } from "./util.js";

export async function tg(env, method, payload) {
  if (env.MOCK === "1") {
    const messageId = Math.floor(Math.random() * 1e9);
    await getInn(env).mockOutboxPush({ method, payload, messageId });
    if (method === "getMe") return { ok: true, result: { username: "lunhaw_owner_demo_bot" } };
    return { ok: true, result: { message_id: messageId } };
  }
  const token = cleanSecret(env.TELEGRAM_BOT_TOKEN);
  if (!token) return { ok: false, description: "TELEGRAM_BOT_TOKEN is not set" };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!data.ok) console.error(`Telegram ${method} failed: ${data.description}`);
    return data;
  } catch (err) {
    console.error(`Telegram ${method} error: ${err.message}`);
    return { ok: false, description: err.message };
  }
}

const LIMIT = 4000; // Telegram allows 4096 characters per message

export async function sendMessage(env, chatId, text, extra = {}) {
  const body = text.length > LIMIT ? text.slice(0, LIMIT - 20) + "\n…(shortened)" : text;
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: body,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

export function buttons(rows) {
  return { reply_markup: { inline_keyboard: rows } };
}

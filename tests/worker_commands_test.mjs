import worker from "../worker/index.js";

const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop();
    const body = init.body ? JSON.parse(init.body) : {};
    sent.push({ method, text: body.text, chat: body.chat_id });
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};

const store = new Map();
const env = {
  TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
  GEMINI_MODEL: "gemini-3.1-flash-lite", GEMINI_MODEL_AUDIO: "gemini-3.5-flash-lite",
  VOICE_REPLY: "voice", VOICE_ID: "charon", TTS_MODEL: "gemini-3.8-flash-lite-tts",
  PAYWALL_ENABLED: "on", VODAFONE_CASH_NUMBER: "01021038392", PRICE_EGP: "100",
  STARS_ENABLED: "off", SUB_DAYS: "30", FREE_DAILY_MESSAGES: "10",
  PLUS_DAILY_MESSAGES: "60", PLUS_DAILY_VOICE: "3", VOICE_GLOBAL_DAILY: "10",
  STATE: {
    get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
    list: async () => ({ keys: [] }),
  },
};

async function post(message, chatId = 555) {
  sent.length = 0;
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: Math.random(), message: { message_id: Math.random() * 1e6 | 0, chat: { id: chatId }, ...message } }),
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return sent.filter((s) => s.method === "sendMessage").map((s) => s.text).join(" || ");
}

console.log("=== /start (owner):", await post({ text: "/start" }));
console.log("=== /start (stranger):", await post({ text: "/start" }, 999));
console.log("=== /subscribe (stranger):", await post({ text: "/subscribe" }, 999));
console.log("=== /mystatus (stranger):", await post({ text: "/mystatus" }, 999));
console.log("=== /mystatus (owner):", await post({ text: "/mystatus" }));
console.log("=== /whoami (owner):", await post({ text: "/whoami" }));

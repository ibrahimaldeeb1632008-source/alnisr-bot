import worker from "../worker/index.js";

const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop();
    const body = init.body ? JSON.parse(init.body) : {};
    sent.push({ method, to: body.chat_id, text: body.text, buttons: body.reply_markup?.inline_keyboard });
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};

const store = new Map();
const env = {
  TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: "x", WEBHOOK_SECRET: "s",
  OWNER_CHAT_ID: "555", PAYWALL_ENABLED: "on", VODAFONE_CASH_NUMBER: "01021038392",
  PRICE_EGP: "100", STARS_ENABLED: "off", SUB_DAYS: "30",
  FREE_DAILY_MESSAGES: "10", PLUS_DAILY_MESSAGES: "60", PLUS_DAILY_VOICE: "3",
  STATE: {
    get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
    list: async () => ({ keys: [] }),
  },
};

async function push(update) {
  sent.length = 0;
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify(update),
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return sent;
}

let uid = 1;
const msg = (chatId, text) => ({ update_id: uid++, message: { message_id: uid, chat: { id: chatId }, text } });
const cb = (chatId, data, name = "Tester") => ({ update_id: uid++, callback_query: { id: String(uid), from: { id: chatId, first_name: name }, data, message: { chat: { id: chatId } } } });

const show = (label, out) => {
  for (const s of out.filter((x) => x.method === "sendMessage")) {
    console.log(`--- ${label} → chat ${s.to}:\n${s.text}`);
    if (s.buttons) console.log("    buttons:", JSON.stringify(s.buttons));
  }
};

show("/subscribe (user 999)", await push(msg(999, "/subscribe")));
for (const plan of ["m1", "q3", "y1"]) {
  show(`click sent:${plan}`, await push(cb(999, `sent:${plan}`)));
}
// موافقة صاحب البوت على باقة ٣ شهور
show("owner ok:999:q3", await push(cb(555, "ok:999:q3", "Ibrahim")));
const sub = JSON.parse(store.get("sub:999"));
const days = Math.round((sub.until - Date.now()) / 86400000);
console.log("sub after q3:", sub.plan, "days≈", days, "egp:", sub.egp);
show("/mystatus (999)", await push(msg(999, "/mystatus")));

import worker from "../worker/index.js";
const sent = [];
globalThis.fetch = async (u, i = {}) => {
  const url = typeof u === "string" ? u : u.url;
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop();
    const b = i.body ? JSON.parse(i.body) : {};
    sent.push({ method, to: b.chat_id, text: b.text || b.caption, buttons: b.reply_markup?.inline_keyboard });
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return new Response("{}");
};
const store = new Map();
const env = { TELEGRAM_BOT_TOKEN: "t", WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
  PAYWALL_ENABLED: "on", VODAFONE_CASH_NUMBER: "01021038392",
  STATE: { get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
           put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } } };
async function push(update) {
  sent.length = 0; const p = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" }, body: JSON.stringify(update) }), env, { waitUntil: (x) => p.push(x) });
  await Promise.all(p); return sent;
}
const show = (l, out) => { for (const s of out) console.log(`--- ${l} [${s.method}] to ${s.to}: ${s.text}`); };

show("ضغط باقة سنة", await push({ update_id: 1, callback_query: { id: "c1", from: { id: 999, first_name: "Ahmed" }, data: "sent:y1", message: { chat: { id: 999 } } } }));
show("بعت نص بدل صورة", await push({ update_id: 2, message: { message_id: 2, chat: { id: 999 }, from: { id: 999, first_name: "Ahmed" }, text: "حوّلت خلاص" } }));
show("بعت سكرين شوت", await push({ update_id: 3, message: { message_id: 3, chat: { id: 999 }, from: { id: 999, first_name: "Ahmed" }, photo: [{ file_id: "PHOTO123", width: 800 }, { file_id: "PHOTO456", width: 1280 }] } }));
console.log("pending:", store.get("pending:999"), "| awaiting:", store.get("awaiting:999"));
show("صاحب البوت وافق", await push({ update_id: 4, callback_query: { id: "c2", from: { id: 555, first_name: "Ibrahim" }, data: "ok:999:y1", message: { chat: { id: 555 } } } }));
console.log("sub:", store.get("sub:999"));

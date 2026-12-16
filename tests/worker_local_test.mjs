// اختبار محلي للworker من غير نشر: بيستخدم Gemini الحقيقي وبيزيّف تليجرام.
import fs from "node:fs";
import worker from "../worker/index.js";

const sent = [];
const realFetch = globalThis.fetch;
const ogg = fs.readFileSync(new URL("./fixtures/note.ogg", import.meta.url));

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org/file/")) {
    return new Response(ogg, { status: 200, headers: { "content-type": "audio/ogg" } });
  }
  if (url.includes("api.telegram.org")) {
    const body = init.body ? JSON.parse(init.body) : {};
    sent.push({ method: url.split("/").pop(), body });
    if (url.includes("getFile")) {
      return new Response(JSON.stringify({ ok: true, result: { file_path: "voice/file_1.oga" } }),
        { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
};

const store = new Map();
const env = {
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  WEBHOOK_SECRET: "s3cret",
  OWNER_CHAT_ID: "",
  GEMINI_MODEL: "gemini-3.5-flash-lite",
  STATE: {
    get: async (k, type) => {
      const v = store.get(k);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  },
};

const pending = [];
const ctx = { waitUntil: (p) => { pending.push(p); } };

async function post(path, body, headers = {}) {
  const req = new Request(`https://alnisr.example${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return worker.fetch(req, env, ctx);
}

function lastReply() {
  const msgs = sent.filter((s) => s.method === "sendMessage");
  return msgs.length ? msgs[msgs.length - 1].body.text : "(لا يوجد رد)";
}

const t0 = Date.now();
await post("/webhook", { update_id: 1, message: { message_id: 11, chat: { id: 555 }, text: "عامل إيه يا نسر؟ عايز أعرف رأيك: أبدأ فيلم العدل بكرة؟" } }, { "x-telegram-bot-api-secret-token": "s3cret" });
await Promise.all(pending.splice(0));
console.log(`text reply (${Date.now() - t0}ms):`, lastReply());

sent.length = 0;
const t1 = Date.now();
await post("/webhook", { update_id: 2, message: { message_id: 12, chat: { id: 555 }, voice: { file_id: "VOICE123", duration: 6 } } }, { "x-telegram-bot-api-secret-token": "s3cret" });
await Promise.all(pending.splice(0));
console.log(`voice reply (${Date.now() - t1}ms):`, lastReply());

console.log("memory:", store.get("memory"));
console.log("chat state:", store.get("chat:555"));

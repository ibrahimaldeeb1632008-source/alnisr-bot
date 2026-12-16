import fs from "node:fs";
import worker from "../worker/index.js";

const fixture = process.argv[2] || "./fixtures/note_en.ogg";
const audio = fs.readFileSync(new URL(fixture, import.meta.url));
const sent = [];
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org/file/")) return new Response(audio, { status: 200 });
  if (url.includes("api.telegram.org")) {
    const body = init.body ? JSON.parse(init.body) : {};
    sent.push({ method: url.split("/").pop(), body });
    if (url.includes("getFile")) return Response.json({ ok: true, result: { file_path: "voice/f.oga" } });
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};

const store = new Map();
const env = {
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  WEBHOOK_SECRET: "s",
  OWNER_CHAT_ID: "555",
  GEMINI_MODEL: "gemini-3.5-flash-lite",
  STATE: {
    get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  },
};
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };

const t0 = Date.now();
const res = await worker.fetch(new Request("https://x/webhook", {
  method: "POST",
  headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
  body: JSON.stringify({ update_id: 1, message: { message_id: 5, chat: { id: 555 }, voice: { file_id: "V", duration: 5 } } }),
}), env, ctx);
await Promise.all(pending);
const msgs = sent.filter((s) => s.method === "sendMessage");
console.log(`voice(${fixture}) ${Date.now() - t0}ms ->`, msgs.length ? msgs[msgs.length - 1].body.text : "(no reply)");

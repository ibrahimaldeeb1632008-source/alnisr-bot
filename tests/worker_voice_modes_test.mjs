import fs from "node:fs";
import worker from "../worker/index.js";

const ogg = fs.readFileSync(new URL("./fixtures/note.ogg", import.meta.url));
let calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org/file/")) return new Response(ogg, { status: 200 });
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop();
    let size = null;
    if (init.body instanceof FormData) {
      const b = init.body.get("voice") || init.body.get("audio");
      size = b ? b.size : null;
    }
    calls.push({ method, size });
    if (method === "getFile") return Response.json({ ok: true, result: { file_path: "v/f.oga" } });
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};

function mkEnv(mode) {
  const store = new Map();
  return {
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    VOICE_REPLY: mode, VOICE_ID: "ar-eg-advisor-7",
    STATE: {
      get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
      put: async (k, v) => { store.set(k, v); },
      delete: async (k) => { store.delete(k); },
    },
  };
}

async function run(env, message, label) {
  calls = [];
  const pending = [];
  const t0 = Date.now();
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 1, message }),
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  console.log(label, `${Date.now() - t0}ms`, JSON.stringify(calls));
}

const textMsg = { message_id: 1, chat: { id: 555 }, text: "عامل إيه يا نسر؟ سطر واحد." };
const voiceMsg = { message_id: 2, chat: { id: 555 }, voice: { file_id: "V", duration: 4 } };

await run(mkEnv("voice"), textMsg, "mode=voice + نص  ->");
await run(mkEnv("voice"), voiceMsg, "mode=voice + فويس ->");
await run(mkEnv("always"), textMsg, "mode=always + نص ->");

import worker from "../worker/index.js";
const sent = []; const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("generativelanguage")) {
    let model = ""; try { model = JSON.parse(init.body || "{}").model || ""; } catch {}
    if (!model.includes("tts")) return Response.json({ steps: [{ content: [{ type: "text", text: "تمام يا إبراهيم." }] }] });
    return Response.json({ output_audio: { data: "QUJD" } });
  }
  if (url.includes("api.telegram.org")) {
    const m = url.split("/").pop(); let t = null;
    if (init.body instanceof FormData) t = init.body.get("voice")?.type || null;
    else { try { t = JSON.parse(init.body || "{}").text || null; } catch {} }
    sent.push([m, t]); return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};
const store = new Map();
const env = { TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: "g", WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
  GEMINI_MODEL: "gemini-3.1-flash-lite", VOICE_REPLY: "voice", VOICE_ID: "charon", TTS_MODEL: "gemini-3.8-flash-lite-tts",
  VOICE_GLOBAL_DAILY: "10", PAYWALL_ENABLED: "off", PLUS_DAILY_VOICE: "3", FREE_DAILY_MESSAGES: "10", PLUS_DAILY_MESSAGES: "60",
  STATE: { get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, put: async (k, v) => store.set(k, v), delete: async (k) => store.delete(k) } };
function dayKey() { return new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" }); }
async function run(label, chat, preGlobal) {
  sent.length = 0; store.clear();
  store.set(`use:${dayKey()}:__all__:voice`, String(preGlobal));
  const p = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 1, message: { message_id: Math.random() * 1e6 | 0, chat: { id: chat }, text: "فويس" } }) }), env, { waitUntil: (x) => p.push(x) });
  await Promise.all(p);
  console.log(label, "| global قبل:", preGlobal, "| بعد:", store.get(`use:${dayKey()}:__all__:voice`), "|", JSON.stringify(sent));
}
await run("صاحب البوت والحصة ٩/١٠", 555, 9);
await run("مشترك عادي والحصة ٩/١٠", 777, 9);
await run("صاحب البوت والحصة ١٠/١٠", 555, 10);

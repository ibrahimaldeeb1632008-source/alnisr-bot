// يتأكد إن سلسلة الصوت: جوجل -> Groq -> EasyVoice -> نص
import worker from "../worker/index.js";
const WAV = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 87, 65, 86, 69]);
const sent = [];
const mode = { google: "429", groq: "ok", easy: "ok" };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("generativelanguage.googleapis.com")) {
    let model = "";
    try { model = JSON.parse(init.body || "{}").model || ""; } catch {}
    if (!model.includes("tts")) return Response.json({ steps: [{ content: [{ type: "text", text: "أهلاً يا إبراهيم." }] }] });
    if (mode.google === "429") return new Response('{"error":{"message":"Rate limit exceeded (limit: 10 requests per day on Free Tier)"}}', { status: 429 });
    return Response.json({ output_audio: { data: "AAAA" } });
  }
  if (url.includes("api.groq.com")) {
    if (mode.groq === "429") return new Response('{"error":{"message":"rate limit reached"}}', { status: 429 });
    return new Response(WAV, { status: 200, headers: { "content-type": "audio/wav" } });
  }
  if (url.includes("easyvoice.ae")) {
    if (mode.easy === "429") return new Response('{"error":{"message":"daily character limit"}}', { status: 429 });
    return new Response(WAV, { status: 200 });
  }
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").pop();
    let text = null;
    if (init.body instanceof FormData) text = init.body.get("voice")?.type || init.body.get("audio")?.type || null;
    else { try { text = JSON.parse(init.body || "{}").text || null; } catch {} }
    sent.push([method, text]);
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(input, init);
};
const store = new Map();
const env = { TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: "g", GROQ_API_KEY: "q", EASYVOICE_API_KEY: "e",
  WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555", PAYWALL_ENABLED: "on", VOICE_REPLY: "voice",
  GEMINI_MODEL: "gemini-3.1-flash-lite", STATE: { get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, put: async (k, v) => store.set(k, v), delete: async (k) => store.delete(k) } };
async function run(label) {
  sent.length = 0; store.clear(); const p = [];
  try {
    await worker.fetch(new Request("https://x/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
      body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 555 }, text: "فويس" } }) }), env, { waitUntil: (x) => p.push(x) });
    await Promise.all(p);
  } catch (e) { console.log(label, "THREW", String(e).slice(0, 200)); return; }
  console.log(label, JSON.stringify(sent));
}
await run("جوجل 429 + Groq شغال:");
mode.groq = "429";
await run("جوجل وGroq 429 + EasyVoice شغال:");
mode.easy = "429";
await run("الكل 429:");

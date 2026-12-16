import worker from "../worker/index.js";
const sent = []; const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org")) {
    const m = url.split("/").pop(); let t = null;
    try { t = JSON.parse(init.body || "{}").text || null; } catch {}
    sent.push([m, t]); return Response.json({ ok: true, result: { message_id: 1 } });
  }
  if (url.includes("generativelanguage")) return Response.json({ steps: [{ content: [{ type: "text", text: "استلمت الملف." }] }] });
  return realFetch(input, init);
};
const store = new Map();
const env = { TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: "g", WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
  GEMINI_MODEL: "gemini-3.1-flash-lite", STATE: { get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, put: async (k, v) => store.set(k, v), delete: async (k) => store.delete(k) } };
async function run(label, message) {
  sent.length = 0; store.clear(); const p = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 555 }, ...message } }) }), env, { waitUntil: (x) => p.push(x) });
  await Promise.all(p);
  console.log(label, JSON.stringify(sent.filter((x) => x[0] === "sendMessage")));
}
await run("ملف ٢٥ ميجا:", { document: { file_id: "D", file_size: 25 * 1024 * 1024, mime_type: "application/pdf", file_name: "x.pdf" } });
await run("ملف ١٩ ميجا:", { document: { file_id: "D", file_size: 19 * 1024 * 1024, mime_type: "application/pdf", file_name: "x.pdf" } });
await run("ملف ١٩.٥ ميجا فيديو:", { video: { file_id: "V", file_size: 19.5 * 1024 * 1024, mime_type: "video/mp4" } });

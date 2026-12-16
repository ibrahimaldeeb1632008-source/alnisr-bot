import worker from "../worker/index.js";
const sent = []; let promptText = "";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("api.telegram.org")) {
    const m = url.split("/").pop(); let t = null;
    try { t = JSON.parse(init.body || "{}").text || null; } catch {}
    sent.push([m, t]); return Response.json({ ok: true, result: { message_id: 1 } });
  }
  if (url.includes("generativelanguage")) {
    try {
      const b = JSON.parse(init.body || "{}");
      promptText = JSON.stringify(b).slice(0, 0) || "";
      const parts = b.input?.[0]?.content || [];
      promptText = parts.map((p) => p.text || "").join("\n");
    } catch {}
    return Response.json({ steps: [{ content: [{ type: "text", text: "ملخص: الفيديو بيتكلم عن كذا." }] }] });
  }
  return realFetch(input, init);
};
const store = new Map();
const env = { TELEGRAM_BOT_TOKEN: "t", GEMINI_API_KEY: "g", WEBHOOK_SECRET: "s", OWNER_CHAT_ID: "555",
  GEMINI_MODEL: "gemini-3.1-flash-lite", STATE: { get: async (k, t) => { const v = store.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, put: async (k, v) => store.set(k, v), delete: async (k) => store.delete(k) } };
async function run(label, text) {
  sent.length = 0; promptText = ""; store.clear(); const p = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 555 }, text } }) }), env, { waitUntil: (x) => p.push(x) });
  await Promise.all(p);
  console.log("=== " + label);
  console.log("prompt_chars:", promptText.length, "| فيه محتوى؟", /محتوى اللينك/.test(promptText));
  console.log("reply:", JSON.stringify(sent.filter((s) => s[0] === "sendMessage")));
}
await run("يوتيوب", "لخصلي الفيديو ده https://www.youtube.com/watch?v=dQw4w9WgXcQ");
await run("مقال", "اقرالي الصفحة دي وقولي فيها ايه https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%82%D8%A7%D9%87%D8%B1%D8%A9");
await run("لينك بايظ", "شوف ده https://example.invalid/xyz");

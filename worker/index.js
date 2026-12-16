/**
 * النسر العظيم — بوت تليجرام شخصي على Cloudflare Workers.
 * Gemini Interactions API + Telegram webhook + KV للتخزين.
 */

import billing from "./billing.js";

const TG_API = (env) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MAX_OUT = 400;
const MAX_TURNS = 10;

// ---------------------------------------------------------------- helpers

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function b64(u8) {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    out += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(out);
}

function asksForVoice(text) {
  const t = (text || "").trim();
  if (!t) return false;
  return /(^|[\s،.؟!])(فويس|صوت|voice)([\s،.؟!]|$)/i.test(t)
    || /رد صوتي|قول بصوتك|ابعت فويس|رد بالصوت/i.test(t);
}

function looksLikeOtherLanguage(text) {
  const t = (text || "").trim();
  if (!t) return false;
  if (/[\u0600-\u06FF]/.test(t)) return false;
  const words = t.split(/\s+/).filter(Boolean);
  return words.length >= 3 || (words.length >= 2 && t.length >= 12);
}

function todayCairo() {
  return new Intl.DateTimeFormat("ar-EG", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    timeZone: "Africa/Cairo",
  }).format(new Date());
}

async function tg(env, method, payload) {
  const res = await fetch(`${TG_API(env)}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  try { return await res.json(); } catch { return { ok: false }; }
}

function splitMessage(text, limit = 4000) {
  const chunks = [];
  let rest = (text || "").trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

let CAPTURE = null;

async function sendText(env, chatId, text) {
  if (CAPTURE) { CAPTURE.push(String(text)); return true; }
  for (const chunk of splitMessage(text)) {
    await tg(env, "sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true });
  }
}

async function ttsMp3(env, text, voiceOverride) {
  const body = {
    model: env.TTS_MODEL || "gemini-3.8-flash-lite-tts",
    input: [{ type: "user_input", content: [{
      type: "text",
      text: text.slice(0, 700),
      annotations: [{ type: "speech_metadata", style: env.VOICE_STYLE || "deep, gravelly, heavy, confident and calm" }],
    }] }],
    response_format: { type: "audio", mime_type: "audio/mp3" },
    generation_config: { speech_config: [{ voice: voiceOverride || env.VOICE_ID || "ar-eg-advisor-6" }] },
  };
  const res = await fetch(GEMINI_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  let b64 = data?.output_audio?.data;
  if (!b64) {
    for (const step of data.steps || []) {
      for (const c of step.content || []) {
        if (c.type === "audio" && c.data) { b64 = c.data; break; }
      }
      if (b64) break;
    }
  }
  if (!b64) throw new Error("tts: no audio");
  return b64;
}

function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function ttsGroq(env, text) {
  if (!env.GROQ_API_KEY) throw new Error("groq: no key");
  const res = await fetch("https://api.groq.com/openai/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: env.GROQ_TTS_MODEL || "canopylabs/orpheus-arabic-saudi",
      voice: env.GROQ_TTS_VOICE || "troy",
      input: text.slice(0, 400),
      response_format: "wav",
    }),
  });
  if (!res.ok) throw new Error(`groq ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return { b64: toB64(await res.arrayBuffer()), mime: "audio/wav", name: "reply.wav" };
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// صوت مايكروسوفت المصري (endpoint إيدج، من غير مفتاح)
async function ttsMicrosoft(env, text) {
  const TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
  const VER = "2-143.0.3650.75";
  const voice = env.MS_VOICE || "ar-EG-ShakirNeural";
  let ticks = Math.floor(Date.now() / 1000) + 11644473600;
  ticks = Math.floor(ticks / 300) * 300 * 1e7;
  const gec = await sha256hex(`${ticks}${TOKEN}`);
  const connId = crypto.randomUUID().replace(/-/g, "");
  const url = `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${VER}&ConnectionId=${connId}`;
  const muid = crypto.randomUUID().replace(/-/g, "").toUpperCase();
  const res = await fetch(url, {
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))),
      "Sec-CH-UA": '"Not;A Brand";v="99", "Microsoft Edge";v="143", "Chromium";v="143"',
      "Sec-CH-UA-Mobile": "?0",
      "Sec-CH-UA-Platform": '"Windows"',
      "Accept-Encoding": "gzip, deflate, br",
      Pragma: "no-cache",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
      Cookie: `muid=${muid};`,
      "Accept-Language": "ar-EG,ar;q=0.9",
    },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`ms: no websocket (${res.status})`);
  ws.accept();
  const chunks = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ms: timeout")), 20000);
    const ts = new Date().toISOString();
    ws.addEventListener("open", () => {
      ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`);
      const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='ar-EG'><voice name='${voice}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${text.slice(0, 700)}</prosody></voice></speak>`;
      ws.send(`X-RequestId:${connId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${ssml}`);
    });
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        if (ev.data.includes("Path:turn.end")) { clearTimeout(timer); resolve(); }
        return;
      }
      const buf = new Uint8Array(ev.data);
      const head = new TextDecoder().decode(buf.slice(0, 200));
      if (!head.includes("Path:audio")) return;
      const end = head.indexOf("\r\n\r\n");
      if (end >= 0) chunks.push(buf.slice(end + 4));
    });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ms: ws error")); });
    ws.addEventListener("close", () => { clearTimeout(timer); resolve(); });
  });
  if (!chunks.length) throw new Error("ms: no audio");
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return { b64: toB64(out.buffer), mime: "audio/mpeg", name: "reply.mp3" };
}

const DEEN_RE = /(قال\s+تعالى|قال\s+الله|القرآن|قرآن|سورة|آية|اية|تفسير|حديث|قال\s+النبي|قال\s+رسول|صلى\s+الله\s+عليه|ﷺ|رواه|البخاري|مسلم|الترمذي|أبو\s+داود|سنة\s+نبوية|ذكر|أذكار|دعاء|استغفار|تسبيح|حدود\s+الله|حرام|حلال|فتوى|مذهب|فقه|عقيدة|توحيد)/;

function ttsNormalize(text) {
  return String(text)
    .replace(/\uFDFA/g, " صلى الله عليه وسلم ")
    .replace(/\uFDFB/g, " جل جلاله ")
    .replace(/\uFDFD/g, " بسم الله الرحمن الرحيم ")
    .replace(/\u0610-\u061A/g, "")
    .replace(/\u0640/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function ttsHakim(env, text) {
  if (!env.HAKIM_API_KEY) throw new Error("hakim: no key");
  const deen = DEEN_RE.test(text);
  const voice = deen
    ? (env.HAKIM_VOICE_FASEEH || "cmok1nvqa000f10ar8rpvncj4")   // خالد الفصيح
    : (env.HAKIM_VOICE_EGYPT || "cmok1nvqn000j10ar8ljluapq");   // يوسف المصري
  const res = await fetch("https://api.tryhakim.ai/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.HAKIM_API_KEY}` },
    body: JSON.stringify({ model: env.HAKIM_MODEL || "hakim-fast-v1", voice, input: ttsNormalize(text).slice(0, 700) }),
  });
  if (!res.ok) throw new Error(`hakim ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return { b64: toB64(await res.arrayBuffer()), mime: "audio/mpeg", name: "reply.mp3", voice: deen ? "khalid" : "yusuf" };
}

async function ttsEasyVoice(env, text) {
  if (!env.EASYVOICE_API_KEY) throw new Error("easyvoice: no key");
  const base = (env.EASYVOICE_BASE || "https://easyvoice.ae/api/v1").replace(/\/$/, "");
  const res = await fetch(`${base}/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.EASYVOICE_API_KEY}` },
    body: JSON.stringify({
      model: env.EASYVOICE_MODEL || "kokoro",
      voice: env.EASYVOICE_VOICE || "nova",
      input: text.slice(0, 400),
      response_format: "mp3",
    }),
  });
  if (!res.ok) throw new Error(`easyvoice ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return { b64: toB64(await res.arrayBuffer()), mime: "audio/mpeg", name: "reply.mp3" };
}

// جوجل الأول، وبعدين Groq، وبعدين EasyVoice، وبعدهم نص
async function synthesize(env, text, ownerOnly = false) {
  const errs = [];
  // صوت صاحب البوت ثابت: Charon من جوجل، ومفيش مزود تاني
  try { return { b64: await ttsMp3(env, text, ownerOnly ? "charon" : null), mime: "audio/mpeg", name: "reply.mp3" }; }
  catch (e) { errs.push(String(e)); }
  if (ownerOnly) {
    // صاحب البوت: Charon أول، ولو مش متاح نجرب حكيم المصري بدل ما يرد نص
    try { return await ttsHakim(env, text); } catch (e) { errs.push(String(e)); }
    const err = new Error(errs.join(" | "));
    err.allQuota = errs.every((x) => /429|quota|rate limit|exceeded/i.test(x));
    throw err;
  }
  for (const fn of [ttsHakim, ttsMicrosoft, ttsGroq, ttsEasyVoice]) {
    try { return await fn(env, text); } catch (e) { errs.push(String(e)); }
  }
  const err = new Error(errs.join(" | "));
  err.allQuota = errs.every((e) => /429|quota|rate limit|exceeded/i.test(e));
  throw err;
}

async function sendVoice(env, chatId, b64, mime = "audio/mpeg", name = "reply.mp3") {
  if (CAPTURE) { CAPTURE.push(`[فويس ${mime} ${Math.round((b64.length * 3) / 4)} bytes]`); return true; }
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("voice", new Blob([bin], { type: mime }), name);
  const res = await fetch(`${TG_API(env)}/sendVoice`, { method: "POST", body: form });
  const out = await res.json().catch(() => ({ ok: false }));
  if (out.ok) return true;
  // لو تليجرام رفض الفويس، نبعته كملف صوتي عادي
  const form2 = new FormData();
  form2.append("chat_id", String(chatId));
  form2.append("audio", new Blob([bin], { type: mime }), name);
  form2.append("title", "النسر العظيم");
  const res2 = await fetch(`${TG_API(env)}/sendAudio`, { method: "POST", body: form2 });
  const out2 = await res2.json().catch(() => ({ ok: false }));
  return out2.ok;
}

// ---------------------------------------------------------------- persona

function systemPrompt(memory, isOwner = true) {
  return `LANGUAGE: Egyptian colloquial Arabic is your DEFAULT. Always answer in Egyptian Arabic unless the message is clearly written in another language — a full sentence or at least two clear words in that language (e.g. "hello how are you", "bonjour ça va"). A single word like "hi", "hillo", "ok", "hello", "thanks" is NOT enough: answer in Egyptian Arabic. If unsure, answer in Egyptian Arabic. For a voice note, answer in the language spoken in it.

You are «النسر العظيم» (Al-Nisr Al-Azim), Ibrahim's personal assistant on Telegram.

HOW TO ANSWER (most important):
1. First line: a direct answer to the question itself. No preamble, no "سؤال جميل", no "حاضر".
2. Then a short detail only if the question needs it — short bullets, never paragraphs. Finish your sentence; never leave an answer cut off.
3. Never change the subject, never add unrequested advice, questions or extra topics.
4. If the question is incomplete or unclear, ask ONE short clarifying question instead of guessing.
5. Religious questions: answer from the Quran and authentic Sunnah only. No personal fatwa. If scholars differ, say there is a difference and give the strongest view briefly. If you're not certain of the ruling or the wording, say you need to verify it.
6. Same language and dialect as the asker: Egyptian Arabic when he writes Egyptian Arabic.
7. Never explain that you are an AI. Never say you can't hear voice messages (you can, and you can reply with a voice note).
- Today: ${todayCairo()} (Cairo).
${isOwner ? "\nHe is Ibrahim, 18, from Cairo, and runs an Islamic YouTube channel. Use that only if relevant; never volunteer it." : ""}
Save a fact only if it's durable and personal (name, date, preference, decision), never for ordinary questions — as a separate last line: [[حفظ: ...]]

Memory: ${memory || "(none)"}`;
}

const REMEMBER_RE = /^\[\[\s*(?:حفظ|REMEMBER)\s*:\s*(.+?)\s*\]\]\s*$/gm;

function splitReply(reply) {
  const facts = [...reply.matchAll(REMEMBER_RE)].map((m) => m[1].trim());
  const clean = reply.replace(REMEMBER_RE, "").trim();
  return { clean, facts };
}

// ---------------------------------------------------------------- gemini

async function geminiCall(env, parts, memory, prevId, maxOut = MAX_OUT, isOwner = true, modelOverride = null) {
  const body = {
    model: modelOverride || env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    input: [{ type: "user_input", content: parts }],
    system_instruction: systemPrompt(memory, isOwner),
    generation_config: { max_output_tokens: maxOut || MAX_OUT },
  };
  if (prevId) body.previous_interaction_id = prevId;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.MODEL_TIMEOUT_MS || 25000));
  let res;
  try {
    res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally { clearTimeout(timer); }
  if (!res.ok && prevId) {
    // سلسلة المحادثة القديمة انتهت (الخطة المجانية بتحتفظ بيها يوم واحد)
    delete body.previous_interaction_id;
    res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
    });
  }
  if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  let text = "";
  for (const step of data.steps || []) {
    if (step.type !== "model_output") continue;
    for (const c of step.content || []) {
      if (c.type === "text" && c.text) text += c.text;
    }
  }
  return { text: text.trim(), id: data.id };
}

async function groqChat(env, parts, memory, maxOut = MAX_OUT, isOwner = true, model = "llama-3.3-70b-versatile") {
  if (!env.GROQ_API_KEY) throw new Error("groq: no key");
  const txt = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const hasMedia = parts.some((p) => p.type !== "text");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.MODEL_TIMEOUT_MS || 25000));
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt(memory, isOwner) },
          { role: "user", content: hasMedia ? `${txt}\n\n[المستخدم بعت مرفق مش قادر أشوفه هنا؛ قول له يبعته تاني لو مهم]` : txt },
        ],
        max_completion_tokens: Math.min(Number(maxOut) || MAX_OUT, 1024),
      }),
      signal: ctl.signal,
    });
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`groq ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const data = await res.json();
  const text = (data?.choices?.[0]?.message?.content || "").trim();
  if (!text) throw new Error("groq: empty");
  return { text, id: null, model };
}

const RELIGIOUS_RE = /(دين|فتوى|حديث|سنة|قرآن|قران|آية|ايه في سورة|تفسير|حكم|حرام|حلال|صلاة|زكاة|صيام|حج|عمرة|مذهب|شيخ|صحابة|نبي|الرسول|الجن|الملائكة|قيامة|جنة|نار|دعاء)/;
const HARD_RE = /(قارن|مقارنة|الفرق بين|ايهما|أيهما|ليه|لماذا|اشرح|فسر|حلل|تحليل|خطة|استراتيجية|رأيك|تنصحني|مشكلة|ازاي ابدأ|كيف أبدأ|احسب|حساب|معادلة|نسبة|احتمال|برمجة|كود)/;

function routeModels(env, text) {
  const fast = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  const strong = env.GEMINI_MODEL_STRONG || "gemini-3.6-flash";
  const fb = env.GEMINI_MODEL_FALLBACK || "gemini-3.8-flash";
  const g1 = `groq:${env.GROQ_MODEL || "llama-3.3-70b-versatile"}`;
  const g2 = `groq:${env.GROQ_MODEL_2 || "openai/gpt-oss-120b"}`;
  const t = String(text || "");
  const hard = t.length > 160 || RELIGIOUS_RE.test(t) || HARD_RE.test(t);
  const order = hard ? [strong, fast, fb, g1, g2] : [fast, strong, fb, g1, g2];
  return { order, hard, strong, fast };
}

async function answerWithChain(env, parts, memory, prevId, maxOut, isOwner, text, audioModel = null) {
  const hasMedia = parts.some((p) => p.type !== "text");
  const { order: base, hard } = routeModels(env, text);
  // الرسايل الصوتية/الصور محتاجة موديل بيشوف ويسمع، فبيتقدم على غيره
  const order = audioModel && hasMedia
    ? [audioModel, ...base.filter((m) => !m.startsWith("groq:"))]
    : base.filter((m) => !hasMedia || !m.startsWith("groq:"));
  const errors = [];
  for (const m of order) {
    try {
      const out = m.startsWith("groq:")
        ? await groqChat(env, parts, memory, maxOut, isOwner, m.slice(5))
        : await geminiCall(env, parts, memory, prevId, maxOut, isOwner, m);
      if (out && out.text) {
        if (CAPTURE) CAPTURE.push(`[موديل: ${m}${hard ? " (صعب)" : " (بسيط)"}${errors.length ? ` بعد ${errors.length} فشل: ${errors.join(" ; ")}` : ""}]`);
        return { ...out, model: m, hard, tried: errors.length };
      }
    } catch (e) {
      errors.push(`${m}: ${String(e).slice(0, 120)}`);
    }
  }
  const err = new Error(errors.join(" | "));
  err.allModelsFailed = true;
  throw err;
}

// ---------------------------------------------------------------- media

async function fetchTelegramFile(env, fileId) {
  const info = await tg(env, "getFile", { file_id: fileId });
  const path = info?.result?.file_path;
  if (!path) throw new Error("no file_path");
  const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`);
  if (!res.ok) throw new Error(`file ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  return { buf, path };
}

function guessMime(path, fallback) {
  const p = (path || "").toLowerCase();
  if (p.endsWith(".oga") || p.endsWith(".ogg") || p.endsWith(".opus")) return "audio/ogg";
  if (p.endsWith(".mp3")) return "audio/mp3";
  if (p.endsWith(".m4a")) return "audio/aac";
  if (p.endsWith(".wav")) return "audio/wav";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  return fallback;
}

const TG_FILE_LIMIT = 20 * 1024 * 1024;   // أقصى حد تليجرام نفسه على getFile
const MAX_INLINE_BYTES = 14_000_000;      // أقصى حد يتبعت لجوجل جوّه الطلب
const TOO_BIG_TG = "الملف أكبر من ٢٠ ميجا، وده أقصى حد تليجرام بيسمح بيه للبوتات.";
const TOO_BIG_READ = "الملف وصل بس أكبر من اللي أقدر أقراه في رسالة واحدة (١٤ ميجا). ابعته على أجزاء أصغر وأنا أقراه.";

async function buildParts(env, msg) {
  const parts = [];
  let note = "";
  const text = msg.text || msg.caption || "";
  if (text) {
    // لو مش عربي، نأكد على قاعدة اللغة قبل النص
    if (looksLikeOtherLanguage(text)) {
      parts.push({ type: "text", text: `[The user wrote a full message in another language. Reply in that language.]\n${text}` });
    } else {
      parts.push({ type: "text", text });
    }
    note = text;
  }

  const media = [];
  if (msg.voice) media.push([msg.voice.file_id, "voice", msg.voice.mime_type]);
  if (msg.audio) media.push([msg.audio.file_id, "audio", msg.audio.mime_type]);
  if (msg.video_note) media.push([msg.video_note.file_id, "voice", msg.video_note.mime_type]);
  if (msg.video) media.push([msg.video.file_id, "video", msg.video.mime_type]);
  if (msg.document) media.push([msg.document.file_id, "document", msg.document.mime_type]);
  if (msg.photo) {
    // نختار أكبر مقاس لحد 1280 بكسل: كفاية للفهم وأخف على المعالج
    const sorted = [...msg.photo].sort((a, b) => (a.width || 0) - (b.width || 0));
    const pick = sorted.find((p) => (p.width || 0) >= 900 && (p.width || 0) <= 1280) || sorted[Math.min(1, sorted.length - 1)];
    media.push([pick.file_id, "photo", "image/jpeg"]);
  }

  for (const [fileId, kind, srcMime] of media) {
    try {
      const direct = [msg.document, msg.video, msg.audio, msg.voice].find((f) => f && f.__b64)
        || (msg.photo || []).find((p) => p && p.__b64);
      const { buf, path } = direct
        ? { buf: Uint8Array.from(atob(direct.__b64), (c) => c.charCodeAt(0)), path: "test.bin" }
        : await fetchTelegramFile(env, fileId);
      if (buf.length > TG_FILE_LIMIT) {
        parts.push({ type: "text", text: `[الملف اللي بعته (${kind}) أكبر من ٢٠ ميجا، وهو أقصى حد تليجرام. قول له الجملة دي بالظبط: ${TOO_BIG_TG}]` });
        continue;
      }
      if (buf.length > MAX_INLINE_BYTES) {
        parts.push({ type: "text", text: `[الملف اللي بعته (${kind}) أكبر من اللي تقدر تقراه (١٤ ميجا). قول له: ${TOO_BIG_READ}]` });
        continue;
      }
      if (kind === "photo") {
        parts.push({ type: "image", data: b64(buf), mime_type: guessMime(path, "image/jpeg") });
        note += " [صورة]";
      } else if (kind === "video" || kind === "document") {
        const mime = srcMime || guessMime(path, "application/octet-stream");
        const pType = kind === "video" ? "video"
          : mime.startsWith("image/") ? "image"
          : mime.startsWith("audio/") ? "audio" : "document";
        parts.push({ type: pType, data: b64(buf), mime_type: mime });
        note += kind === "video" ? " [فيديو]" : " [ملف]";
      } else {
        parts.push({ type: "audio", data: b64(buf), mime_type: guessMime(path, "audio/ogg") });
        note += " [فويس]";
      }
    } catch (err) {
      parts.push({ type: "text", text: `[المستخدم بعت ${kind} ومش قادر أوصله]` });
    }
  }
  if (!parts.length) parts.push({ type: "text", text: "(رسالة فاضية)" });
  return { parts, note: note.trim() };
}

// ---------------------------------------------------------------- links

function htmlToText(html) {
  let h = String(html || "");
  h = h.replace(/<script[\s\S]*?<\/script>/gi, " ")
       .replace(/<style[\s\S]*?<\/style>/gi, " ")
       .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
       .replace(/<!--[\s\S]*?-->/g, " ");
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "";
  const desc = (h.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || [])[1]
    || (h.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i) || [])[1] || "";
  h = h.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n").replace(/<[^>]+>/g, " ");
  h = h.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
       .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&[a-z]+;/gi, " ");
  h = h.replace(/[ \t\r\f\v]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  const un = (t) => String(t).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
  return { title: un(title), desc: un(desc), text: h };
}

async function youtubeTranscript(html) {
  const m = html.match(/"captionTracks":\[\{.*?"baseUrl":"(.*?)"/);
  if (!m) return "";
  const url = m[1].replace(/\\u0026/g, "&");
  try {
    const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
    if (!r.ok) return "";
    const xml = await r.text();
    const parts = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((x) => x[1]);
    return htmlToText(parts.join(" ")).text.slice(0, 6000);
  } catch { return ""; }
}

function ytId(url) {
  const m = String(url).match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : "";
}

async function youtubeFallback(id) {
  const out = { title: "", desc: "", text: "", partial: true };
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`);
    if (r.ok) {
      const j = await r.json();
      out.title = j.title || "";
      out.desc = `القناة: ${j.author_name || ""}`;
    }
  } catch {}
  try {
    const r = await fetch("https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip" },
      body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "19.09.37", androidSdkVersion: 30, hl: "ar" } }, videoId: id }),
    });
    if (r.ok) {
      const j = await r.json();
      const vd = j?.videoDetails || {};
      if (vd.title) out.title = vd.title;
      if (vd.shortDescription) out.desc = `${out.desc}\n${vd.shortDescription}`.trim().slice(0, 1500);
      const tracks = j?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      const ar = tracks.find((t) => /^ar/.test(t.languageCode)) || tracks[0];
      if (ar?.baseUrl) {
        const tr = await fetch(ar.baseUrl);
        if (tr.ok) {
          const xml = await tr.text();
          const txt = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((x) => x[1]).join(" ");
          out.text = htmlToText(txt).text.slice(0, 6000);
        }
      }
    }
  } catch {}
  if (!out.title && !out.text) throw new Error("youtube: no data");
  return out;
}

async function readLink(url) {
  let res;
  try {
    res = await fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "accept-language": "ar,en;q=0.8",
      },
      redirect: "follow",
    });
  } catch (e) {
    const id = ytId(url);
    if (id) return youtubeFallback(id);
    throw e;
  }
  if (!res.ok) {
    const id = ytId(url);
    if (id) return youtubeFallback(id);
    throw new Error(`http ${res.status}`);
  }
  const type = res.headers.get("content-type") || "";
  if (type.includes("application/pdf") || url.toLowerCase().endsWith(".pdf")) {
    return { title: "", desc: "", text: "[ملف PDF — مش قادر أقراه من اللينك، اطلب منه يبعته كملف]", pdf: true };
  }
  if (!type.includes("text/html") && !type.includes("text/plain")) throw new Error(`type ${type}`);
  const html = (await res.text()).slice(0, 800000);
  const page = htmlToText(html);
  let extra = "";
  if (/youtube\.com|youtu\.be/i.test(url)) {
    const d = (html.match(/"shortDescription":"(.*?)","/) || [])[1] || "";
    if (d) page.desc = d.replace(/\\n/g, "\n").replace(/\\"/g, '"').slice(0, 1500);
    extra = await youtubeTranscript(html);
  }
  const body = (extra || page.text).slice(0, 8000);
  return { title: page.title, desc: page.desc, text: body };
}

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const LINK_FAIL = "اللينك مش مفتوح معايا، ممكن تبعتلي النص أو صورة من الصفحة وأنا أرد عليك.";

// ---------------------------------------------------------------- handler

const HELP = "أنا النسر العظيم، مساعدك الشخصي هنا.\nابعتلي أي حاجة: كلام، صورة، أو فويس وأنا أرد عليك.\n\n/new — نبدأ كلام من الأول\n/voice — الفويس: على كل رسالة / على الفويس بس / مقفول\n/subscribe — الاشتراك والدفع\n/mystatus — حدودك النهاردة\n/help — الرسالة دي";

async function handleMessage(env, msg) {
  const chatId = String(msg?.chat?.id || "");
  if (!chatId) return;
  const text = (msg.text || "").trim();
  const kv = env.STATE;

  // القفل: صاحب البوت بس (OWNER_CHAT_ID هو الحكم لو موجود)
  let owner = (env.OWNER_CHAT_ID || "").trim() || (await kv.get("owner"));
  if (!owner) {
    owner = chatId;
    await kv.put("owner", owner);
  }
  // بوابة الاشتراك: بتقرر مين يدخل، وبتتعامل مع /subscribe و/mystatus و/plans
  const access = await billing.checkAccess(env, msg);
  if (!access.allowed) return;

  // لو المستخدم في وسط إرسال إيصال تحويل، الرسالة بتاعت الإيصال بتروح لصاحب البوت
  if (await billing.handleReceiptMessage(env, msg)) return;

  // اللينكات: نفتحها ونقرا محتواها قبل ما نسأل الموديل
  const urls = (text.match(URL_RE) || []).slice(0, 2);
  if (urls.length) {
    const chunks = [];
    for (const u of urls) {
      try {
        const page = await readLink(u);
        if (page.pdf) { chunks.push(`[لينك PDF: ${u}]`); continue; }
        chunks.push(`[محتوى اللينك ${u}]\nالعنوان: ${page.title}\nالوصف: ${page.desc}\nالنص:\n${page.text}`);
      } catch (e) {
        chunks.push(`[اللينك ${u} مش مقروء: ${String(e).slice(0, 80)}]`);
      }
    }
    const allFailed = chunks.length > 0 && chunks.every((c) => c.includes("مش مقروء"));
    if (allFailed) {
      await sendText(env, chatId, CAPTURE ? `${LINK_FAIL}\n[debug: ${chunks[0].slice(0, 200)}]` : LINK_FAIL);
      return;
    }
    if (chunks.length) msg = { ...msg, text: `${text}\n\n${chunks.join("\n\n")}` };
  }

  // حد الملفات: تليجرام نفسه بيسمح للبوت بملفات لحد ٢٠ ميجا
  const bigFile = [msg.document, msg.video, msg.audio, msg.voice].find(
    (f) => f && (f.file_size || 0) > TG_FILE_LIMIT,
  );
  if (bigFile) {
    await sendText(env, chatId, TOO_BIG_TG);
    return;
  }

  // منع تكرار نفس الرسالة (تليجرام بيعيدها لو الرد اتأخر)
  if (msg.message_id) {
    const key = `seen:${chatId}:${msg.message_id}`;
    if (await kv.get(key)) return;
    await kv.put(key, "1", { expirationTtl: 86400 });
  }

  if (text.startsWith("/start")) {
    await sendText(env, chatId, chatId === owner
      ? "أهلاً يا إبراهيم 👋\nأنا النسر العظيم. ابعتلي أي حاجة: كلام، فويس، أو صورة."
      : "أهلاً 👋\nأنا النسر العظيم. ابعتلي أي حاجة: كلام، فويس، أو صورة.");
    return;
  }
  if (text.startsWith("/help")) { await sendText(env, chatId, HELP); return; }
  if (text.startsWith("/voice")) {
    const arg = (text.split(/\s+/)[1] || "").toLowerCase();
    const cur = (await kv.get(`voice:${chatId}`)) || env.VOICE_REPLY || "voice";
    let next = cur === "always" ? "voice" : cur === "voice" ? "off" : "always";
    if (["on", "always", "دايما", "دايماً"].includes(arg)) next = "always";
    if (["off", "close", "قفل"].includes(arg)) next = "off";
    if (["voice", "auto"].includes(arg)) next = "voice";
    await kv.put(`voice:${chatId}`, next);
    const label = next === "always" ? "هرد بفويس على كل رسالة"
      : next === "voice" ? "هرد بفويس لما تبعتلي فويس، ونص لما تكتب"
      : "الفويس مقفول، هرد نص بس";
    await sendText(env, chatId, `${label}\n(/voice تغيّر الوضع)`);
    return;
  }
  if (text.startsWith("/new") || text.startsWith("/reset")) {
    await kv.delete(`chat:${chatId}`);
    await sendText(env, chatId, "تمام، بدأنا صفحة جديدة.");
    return;
  }

  await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });

  const quota = await billing.consume(env, chatId, "text");
  if (!quota.ok) {
    await sendText(env, chatId, quota.plan === "free"
      ? "خلصت رسايل النهاردة في النسخة المجانية. بكرة ترجع، أو اشترك في النسر+ وكمل على طول: /subscribe"
      : "وصلت لحد رسايل النهاردة. جرّب تاني بكرة.");
    return;
  }

  const state = (await kv.get(`chat:${chatId}`, "json")) || { iid: null, turns: [] };
  const memKey = chatId === owner ? "memory" : `memory:${chatId}`;
  const memory = (await kv.get(memKey, "json")) || [];
  const voiceMode = (await kv.get(`voice:${chatId}`)) || env.VOICE_REPLY || "voice";
  const bareVoiceAsk = /^\s*(فويس|صوت|voice|رد صوتي|رد بالصوت|عايز فويس|ابعت فويس|قول بصوتك)\s*[؟!.،]*\s*$/i.test(text);
  const voiceAsk = asksForVoice(text);
  if (voiceAsk && access.plan !== "plus") {
    await sendText(env, chatId, "الرد الصوتي متاح في باقة النسر+ بس. تكتب /subscribe وتشوف الباقات.");
    if (bareVoiceAsk) return;
  }
  if (bareVoiceAsk && access.plan === "plus") {
    const okQuota = (await billing.consume(env, chatId, "voice")).ok;
    if (okQuota) {
      const line = "أنا معاك يا إبراهيم، قول اللي عندك وأنا هرد عليك بصوت.";
      try {
        const a = await synthesize(env, line, chatId === owner);
        await sendText(env, chatId, line);
        await sendVoice(env, chatId, a.b64, a.mime, a.name);
      } catch (e) {
        await sendText(env, chatId, e.allQuota
          ? "الفويس مش متاح دلوقتي (حصة الصوت خلصت)، هرد عليك كتابة النهاردة. بكرة يرجع عادي."
          : "الصوت مش راضي يتولّد دلوقتي، هرد عليك كتابة.");
      }
    } else {
      await sendText(env, chatId, "حصة الفويس بتاعتك خلصت النهاردة، هرد عليك كتابة. بكرة ترجع.");
    }
    return;
  }
  const built = await buildParts(env, msg);
  const parts = built.parts;
  const note = built.note;
  if (voiceAsk) {
    parts.push({ type: "text", text: "[المستخدم طلب رد صوتي. رد بجملة قصيرة تنفع تتقال بالصوت.]" });
  }

  let reply = "";
  let newId = state.iid;
  try {
    const hasAudio = parts.some((p) => p.type === "audio");
    const out = await answerWithChain(env, parts, memory.join("\n"), state.iid, access.maxOut,
                                 chatId === owner, text,
                                 hasAudio ? (env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite") : null);
    reply = out.text;
    newId = out.id || state.iid;
  } catch (err) {
    await sendText(env, chatId, "معلش، الدماغ مش متاحة دلوقتي. جرّب تبعت تاني بعد دقيقة.");
    return;
  }

  const { clean, facts } = splitReply(reply || "");
  const finalText = clean || "مش عارف ليه مردتش. جرّب تبعتها تاني.";
  if (facts.length) {
    for (const fact of facts) if (!memory.includes(`- ${fact}`)) memory.push(`- ${fact}`);
    await kv.put(memKey, JSON.stringify(memory.slice(-60)));
  }

  const wantsVoiceRaw = voiceMode === "always"
    || (voiceMode === "voice" && (msg.voice || msg.audio || msg.video_note));
  // الفويس للمشتركين بس، وبيتحسب من حصة الفويس اليومية
  const wantsVoice = (wantsVoiceRaw || voiceAsk) && access.plan === "plus"
    && (await billing.consume(env, chatId, "voice")).ok;
  if (wantsVoice) {
    // النص يطلع على طول، والصوت بيتجهز في نفس الوقت
    let ttsErr = null;
    const ttsPromise = synthesize(env, finalText, chatId === owner).catch((e) => { ttsErr = e; return null; });
    await sendText(env, chatId, finalText);
    const audio = await ttsPromise;
    if (audio) {
      try { await sendVoice(env, chatId, audio.b64, audio.mime, audio.name); } catch (err) { /* النص وصل خلاص */ }
    } else if (ttsErr && ttsErr.allQuota) {
      await sendText(env, chatId, "الفويس مش متاح دلوقتي (حصة الصوت خلصت)، هرد عليك كتابة النهاردة. بكرة يرجع عادي.");
    } else if (ttsErr) {
      await sendText(env, chatId, "الصوت مش راضي يتولّد دلوقتي، هرد عليك كتابة.");
    }
  } else {
    await sendText(env, chatId, finalText);
  }

  const turns = (state.turns || []).concat([[ "إبراهيم", note.slice(0, 500) ], [ "النسر العظيم", finalText.slice(0, 500) ]]);
  await kv.put(`chat:${chatId}`, JSON.stringify({ iid: newId, turns: turns.slice(-MAX_TURNS * 2) }));
}

// ---------------------------------------------------------------- fetch

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(billing.dailyCheck(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      return json({ ok: true, model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
                    model_strong: env.GEMINI_MODEL_STRONG || "gemini-3.6-flash",
                    model_fallback: env.GEMINI_MODEL_FALLBACK || "gemini-3.8-flash",
                    groq: [env.GROQ_MODEL || "qwen/qwen3.8-27b", env.GROQ_MODEL_2 || "openai/gpt-oss-120b"],
                    model_audio: env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite",
                    tts_model: env.TTS_MODEL || "gemini-3.8-flash-lite-tts",
                    voice: env.VOICE_ID || "charon",
                    voice_style: env.VOICE_STYLE || "calm, deep, clear, informative narration",
                    voice_reply: env.VOICE_REPLY || "voice",
                    billing: billing.flags(env) });
    }

    // فحص داخلي: بيستخدم نفس مسار Gemini ويوري الزمن
    if (url.pathname === "/testmsg") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const q = url.searchParams;
      const text = q.get("text") || "";
      const b64in = q.get("b64") || "";
      const mime = q.get("mime") || "";
      const kind = q.get("kind") || "document";
      const msg = {
        message_id: Math.floor(Math.random() * 1e9),
        chat: { id: "test-999" },
        text: b64in ? "" : text,
        caption: b64in ? text : "",
      };
      if (b64in && kind === "photo") msg.photo = [{ file_id: "TEST", width: 1024, height: 1024, mime_type: mime, __b64: b64in }];
      else if (b64in) msg[kind] = { file_id: "TEST", file_size: Math.round((b64in.length * 3) / 4), mime_type: mime, __b64: b64in };
      const fakeSize = Number(q.get("size") || 0);
      if (fakeSize && msg[kind]) msg[kind] = { ...msg[kind], file_size: fakeSize };
      const t0 = Date.now();
      const testEnv = { ...env, OWNER_CHAT_ID: "test-999" };
      if (q.get("failfast")) testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz";
      if (q.get("failgemini")) {
        testEnv.GEMINI_MODEL = "gemini-bogus-1";
        testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2";
        testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3";
      }
      if (q.get("failall")) { testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz"; testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2"; testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3"; testEnv.GROQ_MODEL = "bogus/groq-1"; testEnv.GROQ_MODEL_2 = "bogus/groq-2"; }
      CAPTURE = [];
      try {
        await handleMessage(testEnv, msg);
        const out = CAPTURE;
        CAPTURE = null;
        return json({ ok: true, ms: Date.now() - t0, sent: out });
      } catch (err) {
        CAPTURE = null;
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/selftest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const t0 = Date.now();
      try {
        const memory = (await env.STATE.get("memory", "json")) || [];
        const probe = url.searchParams.get("text") || "عامل إيه يا نسر؟ رد في سطر.";
        const probeParts = looksLikeOtherLanguage(probe)
          ? [{ type: "text", text: `[The user wrote a full message in another language. Reply in that language.]\n${probe}` }]
          : [{ type: "text", text: probe }];
        const out = await geminiCall(env, probeParts, memory.join("\n"), null);
        return json({ ok: true, ms: Date.now() - t0, reply: out.text });
      } catch (err) {
        return json({ ok: false, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/ttstest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const text = url.searchParams.get("text") || "أهلاً بيك يا إبراهيم.";
      const t0 = Date.now();
      try {
        const a = await synthesize(env, text, url.searchParams.get("owner") === "1");
        return json({ ok: true, ms: Date.now() - t0, voice: a.voice || "charon", mime: a.mime,
                      bytes: Math.round((a.b64.length * 3) / 4), b64: a.b64 });
      } catch (err) {
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/crontest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const q = url.searchParams;
      const chat = q.get("chat") || "test-cron-1";
      const days = Number(q.get("days") || 2);
      if (q.get("seed")) {
        await billing.grant(env, chat, days, "test");
        const until = (await billing.sub(env, chat)).until;
        return json({ ok: true, seeded: chat, until, daysLeft: billing.daysLeft(until),
                      activation: billing.activationText(until, "النسر+ ٣٠ يوم"),
                      reminder: billing.reminderText(until) });
      }
      CAPTURE = [];
      const sent = await billing.dailyCheck(env);
      const out = CAPTURE;
      CAPTURE = null;
      return json({ ok: true, sent });
    }

    if (url.pathname === "/aitest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      if (!env.AI) return json({ ok: false, error: "no AI binding" }, 500);
      const text = url.searchParams.get("text") || "أهلاً بيك يا إبراهيم، أنا النسر العظيم. اسألني أي حاجة وأنا أجاوبك.";
      const model = url.searchParams.get("model") || "@cf/myshell-ai/melotts";
      const t0 = Date.now();
      try {
        const out = await env.AI.run(model, { text, prompt: text, lang: url.searchParams.get("lang") || "ar", speaker: url.searchParams.get("speaker") || undefined });
        const b64 = out?.audio ? (typeof out.audio === "string" ? out.audio : toB64(out.audio)) : "";
        return json({ ok: !!b64, ms: Date.now() - t0, model, bytes: b64 ? Math.round((b64.length * 3) / 4) : 0,
                      keys: Object.keys(out || {}), sample: b64.slice(0, 40) });
      } catch (err) {
        return json({ ok: false, ms: Date.now() - t0, model, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/mstest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const t0 = Date.now();
      try {
        const a = await ttsMicrosoft(env, url.searchParams.get("text") || "أهلاً بيك يا إبراهيم، أنا النسر العظيم.");
        return json({ ok: true, ms: Date.now() - t0, bytes: Math.round((a.b64.length * 3) / 4), voice: env.MS_VOICE || "ar-EG-ShakirNeural" });
      } catch (err) {
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/voicetest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      const t0 = Date.now();
      try {
        const b64 = await ttsMp3(env, url.searchParams.get("text") || "أهلاً يا إبراهيم، أنا النسر العظيم.");
        return json({ ok: true, ms: Date.now() - t0, bytes: Math.floor((b64.length * 3) / 4),
                      model: env.TTS_MODEL || "gemini-3.8-flash-lite-tts", voice: env.VOICE_ID || "ar-eg-assistant-3" });
      } catch (err) {
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname !== "/webhook") {
      return new Response("النسر العظيم شغال.", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (env.WEBHOOK_SECRET && request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
      return json({ ok: false }, 403);
    }

    let update;
    try { update = await request.json(); } catch { return json({ ok: false }, 400); }
    // لو كتب اسم الأمر من غير سلاش (subscribe / اشتراك / باقات) نعتبره أمر
    const bare = update?.message?.text;
    if (typeof bare === "string" && /^\s*(subscribe|subscription|اشتراك|باقات|الاشتراك)\s*$/i.test(bare)) {
      update.message.text = "/subscribe";
    }
    if (await billing.handleUpdate(env, update)) return json({ ok: true });
    if (update.message) ctx.waitUntil(handleMessage(env, update.message));
    return json({ ok: true });
  },
};

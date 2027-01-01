/**
 * النسر العظيم — بوت تليجرام شخصي على Cloudflare Workers.
 * Gemini Interactions API + Telegram webhook + KV للتخزين.
 */

import * as billing from "./billing.js";
import * as features from "./features.js";
import * as appapi from "./appapi.js";
billing.setDocHelpers(docGet, docPatch);
features.setDocHelpers(docGet, docPatch);
export { Ticker, UserDoc } from "./features.js";

async function sput(env, k, v, o) {
  // الحالة بتتحفظ في الـDurable Object الأول (KV عليه حصة كتابة ١٠٠٠ في اليوم)
  try { await docPatch(env, "kv:" + k, { v: String(v), at: Date.now() }); } catch (e) {}
  try { await env.STATE.put(k, v, o); } catch (e) {}
}
async function sget(env, k, type) {
  let val = null;
  try { val = await env.STATE.get(k, type); } catch (e) {}
  if (val === null || val === undefined) {
    try {
      const d = await docGet(env, "kv:" + k);
      if (d && typeof d.v === "string") val = type === "json" ? JSON.parse(d.v) : d.v;
    } catch (e) {}
  }
  return val === undefined ? null : val;
}

const TG_API = (env) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MAX_OUT = 400;
const MAX_TURNS = 5;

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

function cleanMd(s) {
  return String(s || "")
    .replace(/\*\*([^*\n]{1,300})\*\*/g, "$1")
    .replace(/__([^_\n]{1,300})__/g, "$1")
    .replace(/`([^`\n]{1,300})`/g, "$1")
    .replace(/^\s*#{1,6}\s*/gm, "")
    .replace(/[*_]{1,2}/g, "");
}

// ---------------------------------------------------------------- واتساب (Meta Cloud API)
// مسار كامل لكنه مش متفعّل: بيشتغل بس لما WHATSAPP_TOKEN + WHATSAPP_PHONE_ID يتسجلوا.
const WA_GRAPH = "https://graph.facebook.com/v21.0";

async function waGraph(env, path, body) {
  const res = await fetch(`${WA_GRAPH}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try { return await res.json(); } catch { return { error: { message: "bad json" } }; }
}

function waConfigured(env) {
  return !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID);
}

// نافذة الخدمة ٢٤ ساعة: ممنوع نبعت رسالة حرة برّه النافذة
async function waWindowOpen(env, phone) {
  try {
    const at = Number(await sget(env, `wa:last:${phone}`)) || 0;
    return at && Date.now() - at < 24 * 3600 * 1000;
  } catch (e) { return true; }
}

async function waSendText(env, phone, text) {
  if (!waConfigured(env)) return { ok: false, error: "wa not configured" };
  if (!(await waWindowOpen(env, phone))) return { ok: false, error: "window closed" };
  const out = await waGraph(env, `${env.WHATSAPP_PHONE_ID}/messages`, {
    messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "text",
    text: { preview_url: false, body: String(text || "").slice(0, 4000) },
  });
  return { ok: !!out.messages, raw: out };
}

async function waUploadMedia(env, b64, mime, name) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("file", new Blob([bin], { type: mime }), name);
  const res = await fetch(`${WA_GRAPH}/${env.WHATSAPP_PHONE_ID}/media`, {
    method: "POST", headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}` }, body: form,
  });
  const out = await res.json().catch(() => ({}));
  return out.id || null;
}

async function waSendMedia(env, phone, kind, b64, mime, caption = "") {
  if (!waConfigured(env)) return { ok: false, error: "wa not configured" };
  if (!(await waWindowOpen(env, phone))) return { ok: false, error: "window closed" };
  const id = await waUploadMedia(env, b64, mime, kind === "image" ? "image.jpg" : "audio.mp3");
  if (!id) return { ok: false, error: "upload failed" };
  const type = kind === "image" ? "image" : "audio";
  const payload = { messaging_product: "whatsapp", recipient_type: "individual", to: phone, type, [type]: { id } };
  if (kind === "image" && caption) payload.image.caption = String(caption).slice(0, 900);
  const out = await waGraph(env, `${env.WHATSAPP_PHONE_ID}/messages`, payload);
  return { ok: !!out.messages, raw: out };
}

// تحويل نداءات تليجرام لواجهة واتساب لما يكون الرد رايح لواتساب
async function waRoute(env, method, payload) {
  const to = env.__WA.to;
  if (method === "sendChatAction") return { ok: true };
  if (method === "sendMessage") {
    const txt = String(payload.text || "").replace(/<[^>]+>/g, "");
    return await waSendText(env, to, txt);
  }
  if (method === "sendPhoto" && payload.__b64) return await waSendMedia(env, to, "image", payload.__b64, "image/jpeg", payload.caption || "");
  if (method === "sendVoice" && payload.__b64) return await waSendMedia(env, to, "audio", payload.__b64, payload.__mime || "audio/mpeg");
  return { ok: true };
}

// استقبال webhook واتساب: تحقق GET + توقيع HMAC على POST
async function handleWaWebhook(request, env, url) {
  if (request.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") || "";
    if (mode === "subscribe" && env.WA_VERIFY_TOKEN && token === env.WA_VERIFY_TOKEN) {
      return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response("forbidden", { status: 403 });
  }
  const raw = await request.text();
  if (env.WHATSAPP_APP_SECRET) {
    const sig = request.headers.get("x-hub-signature-256") || "";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.WHATSAPP_APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
    const mine = "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (sig !== mine) return json({ ok: false, error: "bad signature" }, 401);
  }
  let body = {};
  try { body = JSON.parse(raw); } catch { return json({ ok: true }); }
  if (!waConfigured(env)) return json({ ok: true, note: "wa not configured" });
  const jobs = [];
  for (const entry of body.entry || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      for (const m of v.messages || []) {
        const from = m.from;
        const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || "";
        if (!from) continue;
        try { await sput(env, `wa:last:${from}`, String(Date.now()), { expirationTtl: 60 * 60 * 48 }); } catch (e) {}
        if (!text) {
          jobs.push(waSendText(env, from, "أنا النسر العظيم — بقرأ النص بس دلوقتي. اكتبلي طلبك وأنا أرد."));
          continue;
        }
        const chatId = `wa:${from}`;
        const env2 = { ...env, __WA: { to: from } };
        const fakeMsg = {
          message_id: Date.now(),
          chat: { id: chatId },
          from: { id: from, first_name: "مستخدم واتساب" },
          text,
        };
        jobs.push(handleMessage(env2, fakeMsg).catch((e) => waSendText(env, from, "حصلت مشكلة، جرّب تاني.")));
      }
    }
  }
  if (jobs.length) { try { await Promise.all(jobs); } catch (e) {} }
  return json({ ok: true, handled: jobs.length });
}

async function tg(env, method, payload) {
  if (env && env.__CAP) {
    const id = (env.__CAP_ID = (env.__CAP_ID || 1) + 1);
    const clean = { ...(payload || {}) };
    if (typeof clean.text === "string") clean.text = cleanMd(clean.text);
    env.__CAP.push({ method, payload: { ...clean, message_id: (payload && payload.message_id) || id } });
    return { ok: true, result: { message_id: (payload && payload.message_id) || id } };
  }
  if (env && env.__WA) return await waRoute(env, method, payload);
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
    const html = mdToHtml(chunk);
    const r = await tg(env, "sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true });
    if (r && r.ok === false) await tg(env, "sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true });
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


// كاش داخلي (Cache API) لقراءات المستخدم: بيلغي الحاجة لقراءة KV في كل رسالة
const CACHE_BASE = "https://cache.internal/";
const cacheUrl = (key) => CACHE_BASE + encodeURIComponent(key);

async function kvGetCached(env, key, ttl = 300) {
  try {
    const hit = await caches.default.match(cacheUrl(key));
    if (hit) return await hit.json();
  } catch (e) { /* الكاش مش حرج */ }
  const val = await env.STATE.get(key, "json");
  if (val !== null && val !== undefined) {
    try {
      await caches.default.put(cacheUrl(key), new Response(JSON.stringify(val), {
        headers: { "cache-control": `max-age=${ttl}` },
      }));
    } catch (e) { /* مش حرج */ }
  }
  return val;
}

async function kvPutCached(env, key, value, opts = {}, ttl = 300) {
  try { await sput(env, key, JSON.stringify(value), opts); } catch (e) { return; }
  try {
    await caches.default.put(cacheUrl(key), new Response(JSON.stringify(value), {
      headers: { "cache-control": `max-age=${ttl}` },
    }));
  } catch (e) { /* مش حرج */ }
}

async function kvDelCached(env, key) {
  await env.STATE.delete(key);
  try { await caches.default.delete(cacheUrl(key)); } catch (e) {}
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// الصوت كله من جوجل (Charon) للجميع. مفيش أي مزود تاني. لو الحصة خلصت → نص.
// ثواني لحد ١٠ صباح القاهرة الجاية (وقت تجدد حصة جوجل الصوتية)
function secsToNextTtsReset() {
  const now = Date.now();
  const cairo = new Date(now + 2 * 3600 * 1000); // UTC+2
  const target = Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate(), 8, 0, 0);
  let ms = target - (now % 86400000 + Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate()) - Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate()));
  const dayStartUtc = Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate()) - 2 * 3600 * 1000;
  ms = target - dayStartUtc - (now - dayStartUtc);
  if (ms <= 0) ms += 86400000;
  return Math.max(300, Math.round(ms / 1000));
}

async function groqTts(env, text) {
  const key = env.GROQ_TTS_KEY || env.GROQ_API_KEY;
  if (!key) throw new Error("groq tts: no key");
  const res = await fetch("https://api.groq.com/openai/v1/audio/speech", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: env.GROQ_TTS_MODEL || "canopylabs/orpheus-arabic-saudi",
      voice: env.GROQ_TTS_VOICE || "fahad",
      input: String(text || "").slice(0, 600),
      response_format: "wav",
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 150);
    const e = new Error(`groq tts ${res.status}: ${body}`);
    e.status = res.status;
    throw e;
  }
  const buf = await res.arrayBuffer();
  if (!buf || !buf.byteLength) throw new Error("groq tts: empty audio");
  return { b64: toB64(buf), mime: "audio/wav", name: "reply.wav", voice: "fahad", provider: "groq" };
}

// الصوت: Groq (orpheus fahad) الأول، وبعده Gemini Charon، ولو الاتنين وقعوا → نص.
async function synthesize(env, text, retries = 2) {
  let groqErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await groqTts(env, text);
    } catch (e) {
      groqErr = e;
      if (attempt < retries && (e.status === 429 || /429|rate limit|quota/i.test(String(e)))) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  // الاحتياطي: Gemini Charon
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const b64 = await ttsMp3(env, text, "charon");
      return { b64, mime: "audio/mpeg", name: "reply.mp3", voice: "charon", provider: "gemini" };
    } catch (e) {
      lastErr = e;
      const transient = /429|quota|rate limit|exceeded/i.test(String(e));
      if (attempt < retries && transient) { await new Promise((r) => setTimeout(r, 1200 * (attempt + 1))); continue; }
      break;
    }
  }
  const err = new Error(`groq: ${String(groqErr).slice(0, 120)} | gemini: ${String(lastErr).slice(0, 120)}`);
  err.allQuota = /429|quota|rate limit|exceeded/i.test(String(lastErr)) || /429|rate limit|quota/i.test(String(groqErr));
  throw err;
}

// الأحاديث: لازم تتطابق مع نص صحيح البخاري/مسلم المخزّن، وإلا بتتشال
const DIAC_RE = /[\u0617-\u061A\u064B-\u0652\u0670\u06D6-\u06ED]/g;
function normHadith(x) {
  let t = String(x || "").replace(DIAC_RE, "");
  t = t.replace(/[أإآٱ]/g, "ا").replace(/[ىي]/g, "ي").replace(/[ةه]/g, "ه");
  t = t.replace(/[^\u0621-\u064A0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  return t;
}

let HADITH_MEMO = null;
async function hadithIndex(env) {
  if (HADITH_MEMO) return HADITH_MEMO;
  const load = async (book) => {
    try {
      const hit = await caches.default.match(cacheUrl(`hadith:${book}`));
      const txt = hit ? await hit.text() : await env.STATE.get(`hadith:${book}`);
      if (!txt) return [];
      if (!hit) {
        try { await caches.default.put(cacheUrl(`hadith:${book}`), new Response(txt, { headers: { "cache-control": "max-age=3600" } })); } catch (e) {}
      }
      return JSON.parse(txt);
    } catch (e) { return []; }
  };
  const [b, m] = await Promise.all([load("bukhari"), load("muslim")]);
  HADITH_MEMO = [...b, ...m];
  return HADITH_MEMO;
}

/** بيدوّر على نص الحديث في الصحيحين. بيرجع {book, number} أو null */
async function verifyHadith(env, quote) {
  const q = normHadith(quote);
  if (q.length < 15) return null;
  const idx = await hadithIndex(env);
  // بنجرب نوافذ من أول النص ووسطه وآخره: الموديل بيكتب الحديث بصياغة قريبة مش حرفية
  const wins = new Set();
  const sizes = [70, 45, 30];
  for (const size of sizes) {
    if (q.length < size) continue;
    for (const startFrac of [0, 0.25, 0.5, 0.7]) {
      const start = Math.floor((q.length - size) * startFrac);
      wins.add(q.slice(start, start + size));
    }
  }
  if (!wins.size && q.length >= 12) wins.add(q);
  for (const w of wins) {
    if (w.length < 12) continue;
    for (const it of idx) if (it.s && it.s.includes(w)) return { book: it.b, number: it.n };
  }
  return null;
}

const BOOK_AR = { bukhari: "البخاري", muslim: "مسلم" };

// بنشيل أي مرجع حديث الموديل كتبه بنفسه قبل ما نحط المرجع المتحقق
function cleanModelRefs(t) {
  let x = String(t || "");
  x = x.replace(/\((?:صحيح\s+)?(?:البخاري|مسلم|أبو\s*داود|الترمذي|النسائي|ابن\s*ماجه|أحمد)[^)]{0,60}\)/g, "");
  x = x.replace(/(?:رواه|روى|أخرجه)\s+(?:البخاري|مسلم|أبو\s*داود|الترمذي|النسائي|ابن\s*ماجه)[^\n.،]{0,25}/g, "");
  x = x.replace(/\(\s*[،,]\s*/g, "(").replace(/\s*[،,]\s*\)/g, ")");
  return x.replace(/[ \t]{2,}/g, " ").replace(/\s+([.،])/g, "$1");
}

/** بيشيل أي رقم حديث كتبه الموديل جنب اسم كتاب — الأرقام بتيجي من التحقق بس */
function stripHadithNumbers(t) {
  const x = String(t || "");
  return x.replace(/(البخاري|مسلم|الترمذي|النسائي|أبو\s*داود|ابن\s*ماجه|أحمد)([^\n]{0,90})/g, (m, book, tail) =>
    book + tail
      .replace(/(?:،|,)?\s*(?:رقم|برقم|رقمه)\s*[٠-٩0-9]{1,5}/g, "")
      .replace(/\(\s*[،,]?\s*\)/g, "")
      .replace(/\s*[،,]\s*[،,]/g, "،")
      .replace(/\s{2,}/g, " ")
  );
}

/** بيمسح/يثبّت أي حديث في الرد حسب التحقق */
async function checkHadiths(env, text, chatId) {
  const pre = stripHadithNumbers(cleanModelRefs(text));
  const spans = [...String(pre).matchAll(/[«"]([^«»"]{25,400})[»"]/g)];
  if (!spans.length) return { text, changed: 0, used: [] };
  let out = String(pre);
  let changed = 0;
  const used = [];
  for (const m of spans) {
    const quote = m[1];
    const v = await verifyHadith(env, quote);
    if (v) {
      const ref = ` (رواه ${BOOK_AR[v.book] || v.book}، رقم ${v.number})`;
      out = out.replace(m[0], `«${quote}»${ref}`);
      used.push({ quote: quote.slice(0, 80), book: v.book, number: v.number });
    } else {
      // مش موجود في الصحيحين: نشيل الجملة اللي فيها الاقتباس
      const esc = m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`[^.!؟\\n]*${esc}[^.!؟\\n]*[.!؟]?`, "g");
      out = out.replace(re, "");
      changed++;
    }
  }
  if (used.length) {
    const k = `hadithlog:${features.cairoDayStr()}`;
    try {
      const prev = (await sget(env, k, "json")) || [];
      await sput(env, k, JSON.stringify(prev.concat(used).slice(-200)), { expirationTtl: 172800 });
    } catch (e) {}
  }
  if (changed) {
    try {
      const k2 = `hadithreject:${features.cairoDayStr()}`;
      await sput(env, k2, String(Number(await sget(env, k2) || 0) + changed), { expirationTtl: 172800 });
    } catch (e) {}
    out = out.replace(/\n{3,}/g, "\n\n").trim();
    if (out.length < 40) out = "مش هقدر أستشهد بحديث من غير مرجع موثوق. اسألني عن الآيات أو الأحكام وأنا أجاوبك من المصادر المتاحة.";
  }
  // ضمانة أخيرة: نشيل أي رقم حديث كتبه الموديل، مع حماية المراجع اللي التحقق حطها
  if (used.length) {
    const keep = [];
    out = out.replace(/\(رواه [^)]{2,40}\)/g, (m) => { keep.push(m); return `\u0001${keep.length - 1}\u0001`; });
    out = stripHadithNumbers(out);
    out = out.replace(/\u0001(\d+)\u0001/g, (m, i) => keep[Number(i)] || m);
  }
  out = out.replace(/(\(رواه [^)]{2,40}\))\s*\(\s*\d{1,5}\s*\)/g, "$1");
  out = out.replace(/\s*\(\s*\d{1,5}\s*\)\s*(\(رواه)/g, " $1");
  return { text: out.replace(/\n{3,}/g, "\n\n").trim(), changed, used };
}

// تلميحات محتوى: بتتحقن في التعليمات لما الطلب يخص فيديو/يوتيوب
const CONTENT_HINTS = [
  { re: /(سكريبت|script)/i, hint: "المطلوب سكريبت فيديو: اكتبه بمشاهد مرقّمة (هوك أول ٣ ثواني، جسم، خاتمة بدعوة للتفاعل)، وكل مشهد بسطر فيه الصورة + الكلام + مدة تقريبية. خليه بالعامية المصرية اللي تتقال." },
  { re: /(عنوان|عناوين|title)/i, hint: "المطلوب عناوين: ادّي ٥ عناوين مختلفة الزاوية (سؤال، رقم، مفاجأة، فايدة، تحذير)، كل واحد أقل من ٦٠ حرف وقابل للنقر من غير مبالغة كاذبة." },
  { re: /(وصف|هاشتاج|هاشتاجات|hashtag)/i, hint: "المطلوب وصف يوتيوب: أول سطرين فيهما كلمات البحث، بعدهم ٣-٥ سطور فايدة، وفي الآخر ١٠-١٥ هاشتاج مناسبين." },
  { re: /(سلسلة|سلسله|series)/i, hint: "المطلوب أفكار سلسلة: ٥-٧ حلقات مرتبة، كل حلقة عنوان + فكرة في سطر + ليه الناس هتتابع." },
  { re: /(شورت|شورتس|shorts|ريلز|reels)/i, hint: "المطلوب تقسيم لشورتس: قسّم المحتوى لمقاطع ٢٠-٤٥ ثانية، وكل مقطع بتوقيته من الفيديو الأصلي + هوك." },
  { re: /(ثامبنيل|thumbnail|صورة مصغرة)/i, hint: "المطلوب أفكار ثامبنيل: ٥ أفكار بوصف بصري دقيق (إيه في الصورة، النص القصير اللي عليها، الألوان)." },
  { re: /(تعليق مثبت|مثبت)/i, hint: "المطلوب تعليق مثبت: تعليق قصير يشجع التفاعل ويسأل سؤال واحد." },
  { re: /(قصة\s*نبي|قصص\s*الأنبياء|قصص\s*الانبياء|سيرة\s*النبي)/i, hint: "المطلوب قصة نبي: احكي القصة من القرآن الكريم بس (سورة وآية لكل مشهد)، بترتيب زمني، وبعامية مبسطة. ممنوع أي تفصيل مش في القرآن أو حديث صحيح، وممنوع الإسرائيليات، ولو فيه تفصيل مش ثابت قول: الله أعلم." },
  { re: /(ترجم|ترجمة|translate)/i, hint: "المطلوب ترجمة: ترجم النص كامل من غير تلخيص ولا حذف، وحافظ على النبرة والأسماء والأرقام زي ما هي، ولو فيه مصطلح غامض سيب الأصل بين قوسين." },
  { re: /(لخص|تلخيص|ملخص|summary)/i, hint: "المطلوب تلخيص: ٥-٧ نقاط قصيرة بالأهم الأول، وكل نقطة سطر واحد، وفي الآخر سطر «الخلاصة في جملة»." },
];

const SIMPLE_RE = /(ببساطة|ببساطه|زي طفل|زى طفل|بسطها|بسّطها|زي صاحبي|زى صاحبى)/i;
const DETAIL_RE = /(بالتفصيل|بالتفصيل|تفصيل|اشرح بالتفصيل)/i;

function styleHint(text) {
  const t = String(text || "");
  if (RELIGIOUS_RE.test(t)) {
    return "\n\nأسلوب الشرح الديني (وضع الشيخ): عربية فصحى مبسطة بأدب ووقار، بلا هزار ولا إيموجي. البنية: الحكم/المعنى في جملة واضحة أولًا، ثم الدليل (آية من المصحف أو حديث متحقق بمرجعه ورقمه)، ثم تفصيل مبسط، ثم مثال واقعي، ثم تنبيه قصير. «ﷺ» بعد النبي، «رحمه الله» عند ذكر العلماء، «سبحانه وتعالى» عند ذكر الله بلا مبالغة. لو المسألة خلافية: «وفيها خلاف بين أهل العلم» + الأقوال باختصار + «والراجح كذا» فقط لو الراجح واضح. ممنوع نسبة قول لعالِم بغير مصدر."
      + (SIMPLE_RE.test(t) ? "\n(المستخدم طلب تبسيط: خفف الأسلوب وبسّط من غير ما تفقد الدليل.)" : "");
  }
  return "\n\nأسلوب الشرح: يعني إيه ببساطة → ليه/إزاي بيحصل → مثال واقعي → أهم نقطة تفتكرها. من غير عناوين متكلفة ولا مقدمات. ممنوع تأليف أرقام أو إحصاءات أو تواريخ — لو مش متأكد قول «مش متأكد». لو فيه خطوات عملية خليها مرقمة."
    + (SIMPLE_RE.test(t) ? "\n(المستخدم طلب تبسيط جدًا: زي ما تشرح لطفل، جمل قصيرة جدًا وأمثلة من حياته.)" : "")
    + (DETAIL_RE.test(t) ? "\n(المستخدم طلب تفصيل: وسّع بأرقام وأمثلة وخطوات.)" : "");
}

function contentHint(text) {
  const t = String(text || "");
  const found = CONTENT_HINTS.filter((c) => c.re.test(t)).slice(0, 2).map((c) => c.hint);
  return found.length ? "\n\n" + found.join("\n") : "";
}

function mdToHtml(text) {
  let t = String(text || "");
  t = t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  t = t.replace(/\*\*([^*\n]{1,200})\*\*/g, "<b>$1</b>");
  t = t.replace(/(^|[^*])\*([^*\n]{1,200})\*(?!\*)/g, "$1<b>$2</b>");
  t = t.replace(/__([^_\n]{1,200})__/g, "<b>$1</b>");
  t = t.replace(/`([^`\n]{1,200})`/g, "<code>$1</code>");
  t = t.replace(/^\s*#{1,6}\s*/gm, "");
  t = t.replace(/[*_]{1,2}/g, "");
  return t;
}

/** يطلع اختيارات مرقّمة قصيرة من آخر الرد ويحوّلها أزرار */
function extractOptions(text) {
  const lines = String(text || "").split("\n");
  const opts = [];
  for (const raw of lines) {
    const line = raw.trim();
    const m = line.match(/^(?:[١-٩]|[1-9])[).\-]\s*(.+)$/);
    if (!m) continue;
    let label = m[1].replace(/[*_`]/g, "").trim();
    const colon = label.split(/[:：]/)[0].trim();
    if (colon.length >= 3 && colon.length <= 40) label = colon;
    else {
      const words = label.split(/\s+/).slice(0, 5).join(" ").replace(/[،,.]$/, "");
      label = words;
    }
    if (label.length >= 3 && label.length <= 42) opts.push(label);
  }
  if (opts.length < 3 || opts.length > 8) return [];
  return opts.slice(0, 8);
}

const QUICK_KB = {
  inline_keyboard: [[
    { text: "وضّح أكتر", callback_data: "act:more" },
    { text: "مثال", callback_data: "act:ex" },
    { text: "ابعت فويس", callback_data: "act:voice" },
  ]],
};

async function sendTextKb(env, chatId, text, kb) {
  PLACE.delete(String(chatId));
  if (CAPTURE) {
    CAPTURE.push(text);
    if (kb) CAPTURE.push(`[أزرار: ${kb.inline_keyboard.flat().map((b) => `${b.text} → ${b.callback_data}`).join(" | ")}]`);
    return -1;
  }
  const html = mdToHtml(text);
  const r = await tg(env, "sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", reply_markup: kb });
  if (r && r.ok === false) {
    const r2 = await tg(env, "sendMessage", { chat_id: chatId, text: String(text).replace(/[*_`#]/g, ""), reply_markup: kb });
    return r2?.result?.message_id || null;
  }
  return r?.result?.message_id || null;
}

const PLACE = new Map();
async function sendPlaceholder(env, chatId, text) {
  if (CAPTURE) { CAPTURE.push(`[مؤقت: ${text}]`); return -1; }
  const r = await tg(env, "sendMessage", { chat_id: chatId, text });
  const id = r?.result?.message_id || null;
  if (id) PLACE.set(String(chatId), id);
  return id;
}

async function editTextKb(env, chatId, messageId, text, kb) {
  PLACE.delete(String(chatId));
  if (CAPTURE || !messageId || messageId === -1) {
    if (CAPTURE) {
      CAPTURE.push(text);
      if (kb) CAPTURE.push(`[أزرار: ${kb.inline_keyboard.flat().map((b) => `${b.text} → ${b.callback_data}`).join(" | ")}]`);
    }
    return;
  }
  const html = mdToHtml(text);
  const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text: html, parse_mode: "HTML", reply_markup: kb });
  if (!r || r.ok === false) return await sendTextKb(env, chatId, text, kb);
  return messageId;
}

/** ٣ أزرار مقترحة على حسب موضوع الرد — بتتولد بعد ظهور الرد، مش بتأخره */
async function suggestButtons(env, chatId, replyText) {
  try {
    const out = await groqChat(env,
      [{ type: "text", text: `الرد ده اتبعت لمستخدم في تليجرام:\n"""${String(replyText).slice(0, 700)}"""\n\nاقترح ٣ أزرار قصيرة (٢-٤ كلمات) بالعامية المصرية تكون الخطوة الجاية المنطقية من الموضوع (لو الموضوع فيديو: اكتب السكريبت/عناوين/كابشن — دين: الدليل/المصدر/وضّح أكتر — مذاكرة: خطة أسبوع/اختبرني/مثال). ممنوع كلمات إنجليزي أو عبارات عامة زي «اقرأ المزيد». رجّع JSON بس بالشكل: {"b":["...","...","..."]}` }],
      "", 400, false, env.GROQ_MODEL_2 || "openai/gpt-oss-120b", 6000, "", "");
    const m = out.text.match(/\{[\s\S]*\}/);
    const arr = JSON.parse(m ? m[0] : out.text).b;
    const clean = (arr || []).filter((x) => typeof x === "string" && x.trim())
      .map((x) => x.trim().replace(/[*_`"]/g, "").slice(0, 26))
      .filter((x) => /[\u0600-\u06FF]/.test(x) && !/[a-zA-Z]{4,}/.test(x))
      .slice(0, 3);
    if (clean.length < 3) return null;
    // التخزين هنا مش أساسي: لو KV وقع، الأزرار تطلع برضه
    try {
      const last = await sget(env, `suglast:${chatId}`, "json");
      if (last && JSON.stringify(last) === JSON.stringify(clean)) return clean;
      await sput(env, `suglast:${chatId}`, JSON.stringify(clean), { expirationTtl: 3600 });
      await sput(env, `sug:${chatId}`, JSON.stringify(clean), { expirationTtl: 3600 });
    } catch (e) {}
    return clean;
  } catch (e) { return null; }
}

/** اقتراحات محلية سريعة من غير موديل — بتشتغل حتى لو كل المزوّدين وقعوا */
function localSuggest(q, reply) {
  const s = `${q} ${reply}`;
  const has = (re) => re.test(s);
  if (has(/صلا|وضو|زكا|صوم|صيام|حج|عمرة|حديث|قرآن|قران|دعاء|سنة|فقه|حكم|حرام|حلال/))
    return ["الدليل من السنة", "الخطوات بالترتيب", "اختبرني فيه"];
  if (has(/فيديو|شورت|يوتيوب|ريلز|مونتاج|سكريبت/))
    return ["اكتب سكريبت", "عناوين بديلة", "كابشن"];
  if (has(/درس|مذاكرة|امتحان|منهج|انجليزي|كلمات|لغة/))
    return ["اختبرني", "مثال تاني", "خطة أسبوع"];
  if (has(/سعر|تكلفة|جنيه|دولار|مصاريف|ميزانية/))
    return ["قارن بالبدائل", "احسبها تاني", "وفّر إزاي"];
  return [];   // مفيش اقتراح مناسب؟ بلاش أزرار أحسن من أزرار مش ليها معنى
}

async function buildKb(env, chatId, text, local = null) {
  const opts = extractOptions(text);
  const rows = [];
  // أزرار موضوعية على حسب السؤال/الرد — من غير أي موديل
  const topic = local || localSuggest(text, text);
  if (Array.isArray(topic) && topic.length) {
    await sput(env, `sug:${chatId}`, JSON.stringify(topic), { expirationTtl: 3600 });
    rows.push(topic.map((lbl, i) => ({ text: lbl, callback_data: `sug:${i}` })));
  }
  if (opts.length) {
    await sput(env, `opts:${chatId}`, JSON.stringify(opts), { expirationTtl: 3600 });
    for (let i = 0; i < opts.length; i += 3) {
      rows.push(opts.slice(i, i + 3).map((o, j) => ({ text: o.slice(0, 28), callback_data: `opt:${i + j}` })));
    }
  }
  return { inline_keyboard: rows };
}

async function sendVoice(env, chatId, b64, mime = "audio/mpeg", name = "reply.mp3") {
  if (env && env.__CAP) { env.__CAP.push({ method: "sendVoice", payload: { chat_id: chatId, __b64: b64, __mime: mime } }); return true; }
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

async function sendPhoto(env, chatId, b64, caption = "") {
  if (env && env.__CAP) { env.__CAP.push({ method: "sendPhoto", payload: { chat_id: chatId, __b64: b64 } }); return true; }
  if (CAPTURE) { CAPTURE.push(`[صورة ${Math.round((b64.length * 3) / 4)} bytes] ${caption}`.trim()); return true; }
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", String(caption || "").slice(0, 900));
  form.append("photo", new Blob([bin], { type: "image/jpeg" }), "image.jpg");
  const res = await fetch(`${TG_API(env)}/sendPhoto`, { method: "POST", body: form });
  const out = await res.json().catch(() => ({ ok: false }));
  return !!out.ok;
}

async function sendDocument(env, chatId, text, filename, caption = "", mime = "text/html") {
  if (CAPTURE) { CAPTURE.push(`[ملف ${filename} ${text.length} chars] ${caption}`.trim()); return true; }
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", String(caption).slice(0, 900));
  form.append("document", new Blob([new TextEncoder().encode(text)], { type: mime }), filename);
  const res = await fetch(`${TG_API(env)}/sendDocument`, { method: "POST", body: form });
  const out = await res.json().catch(() => ({ ok: false }));
  return !!out.ok;
}

// قاموس عربي → إنجليزي بسيط لبرومبت الصور (لو الموديل فشل)
function arToEnPrompt(subject) {
  const s = String(subject || "");
  const map = [["نسر", "majestic golden eagle"], ["عقاب", "eagle"], ["قمر", "full moon in a dark night sky"],
    ["لوجو", "minimal modern logo"], ["شعار", "minimal emblem"], ["أسد", "lion"], ["اسد", "lion"],
    ["بحر", "calm sea at sunset"], ["مدينة", "city skyline"], ["جبل", "mountain peak"], ["قطة", "cat"],
    ["كلب", "dog"], ["وردة", "rose flower"], ["سيارة", "sports car"], ["فضاء", "deep space nebula"],
    ["شمس", "sun"], ["مطر", "rain"], ["صحراء", "desert dunes"], ["مسجد", "mosque"], ["كتاب", "open book"],
    ["طفل", "child"], ["بنت", "young girl"], ["ولد", "young boy"], ["رجل", "man"], ["مرأة", "woman"],
    ["فارس", "knight on horseback"], ["سيف", "sword"], ["قلعة", "ancient castle"], ["سفينة", "ship"],
    ["طائرة", "airplane"], ["كرة", "football"], ["قهوة", "coffee cup"], ["شجرة", "tree"], ["زهرة", "flower"]];
  const parts = [];
  for (const [ar, en] of map) if (s.includes(ar)) parts.push(en);
  return parts.length ? parts.join(", ") : "";
}

// توليد صور على Cloudflare Workers AI (flux-1-schnell) — حصة مجانية يومية بدون كارت
async function genImage(env, promptEn, steps = 4) {
  if (!env.AI) throw new Error("ai binding missing");
  const out = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
    prompt: String(promptEn || "").slice(0, 900),
    steps: Math.min(8, Math.max(1, steps)),
  });
  let b64 = out && (out.image || out.result?.image || out.data?.image);
  if (!b64 && out && typeof out === "object") {
    // بعض الموديلات بترجع Uint8Array
    const any = Object.values(out).find((v) => v instanceof Uint8Array || v instanceof ArrayBuffer);
    if (any) b64 = toB64(any instanceof ArrayBuffer ? any : any.buffer);
  }
  if (!b64) throw new Error("ai: no image " + JSON.stringify(out).slice(0, 120));
  if (typeof b64 !== "string") b64 = String(b64);
  return b64;
}

const IMG_REQ = /(ارسم|ارسمل[يى]|ارسملي|اعمل|اعملي|اعمل[يى]|صمم|صممي|ولّد|ولد|خليك|سوّي|سوي)\s*(لي|لى|لنا)?\s*(صورة|صوره|صور|رسمة|رسمه|لوجو|شعار|بوستر|خلفية)/i;
const IMG_WORD = /\b(image|photo|logo|poster|picture|draw)\b/i;

// ---------------------------------------------------------------- persona

function systemPrompt(memory, isOwner = true, history = "", style = "", light = false) {
  if (light) {
    const h = String(history || "").split("\n").filter(Boolean).slice(-4).join("\n");
    return `انت «النسر العظيم»، مساعد ${isOwner ? "إبراهيم" : "المستخدم"} على تليجرام.
عامية مصرية قصيرة، وادخل في الجواب على طول — ممنوع مقدمات ولا «بالطبع» ولا «مش فاهم».
متقولش إنك بوت ولا تشرح نفسك. لو السؤال ديني: متألفش حديث ولا تنسب لعالِم من غير مصدر، والمسألة الخلافية قول «فيها خلاف».
النهاردة: ${todayCairo()} (القاهرة).${h ? `\nآخر الكلام:\n${h}` : ""}${memory ? `\nملف عنه: ${String(memory).slice(0, 400)}` : ""}`;
  }
  return `LANGUAGE: Egyptian colloquial Arabic by default. Answer in another language only if the message is a full sentence (or 2+ clear words) in it. A single word like "hi"/"ok" stays Arabic.

You are «النسر العظيم», ${isOwner ? "Ibrahim's" : "the user's"} personal assistant on Telegram.

RULES:
1. عامية مصرية زي صاحبك. جمل قصيرة. ممنوع فصحى رسمية («يمكنك»، «ينبغي»).
2. ادخل في الجواب على طول. ممنوع «بالطبع» أو مقدمات أو خواتيم أو «لو محتاج حاجة تانية».
3. أول سطر = الجواب. التفصيل بعده بس لو محتاج.
4. ممنوع «مش فاهم» أو تطلب إعادة صياغة — اسأل سؤال توضيح واحد قصير.
4ب. لو ردك السابق كان سؤال توضيحي والمستخدم رد بكلمة أو كلمتين من غير تفاصيل جديدة، ممنوع تسأل سؤال توضيحي تاني: اختار الاتجاه الأقرب وابدأ التنفيذ، أو اعرض ٣ اختيارات مرقّمة (١ ٢ ٣) يختار منها. ممنوع تكرر نفس السؤال بصيغة تانية.
5. متكررش نفس الجمل ولا نفس القالب كل مرة.
6. لو بعت صورة/ملف/فويس: اقراه ورد على اللي جواه على طول.
6هـ. رقم محفظة فودافون كاش ممنوع تكتبه بالإنجليزي أو لأي حد برة مصر — الدفع ده لمصر بس، والرسالة بتاعة الاشتراك هي اللي بتعرضه.
6د. لو الطلب بيسمّي حاجة تتبني (لعبة، تطبيق، موقع، منصة، بوت، مسلسل، فيلم، كود) — دي بتتنفذ في مسار بناء مخصص. لو وصلت لك، متجاوبش بنصايح تقنية عن مكتبات أو توكنات، ومتكتبش شرح طويل: قول سطر واحد إنك بتجهزها.
6ج. ممنوع توعد بمونتاج فيديو أو أنيميشن أو تسليم فيلم جاهز — الإمكانيات الحقيقية: خطط إنتاج وسكريبتات وتقطيع مشاهد، توليد صور، صفحات HTML، وترجمة لأي لغة. لو طلب حاجة مش متاحة قول بصراحة إنها مش متاحة هنا وقدّم أقرب حاجة متاحة.
6b. إنت بتولّد الصور بنفسك. ممنوع تمامًا تكتب للإنسان «برومبت جاهز» أو تقوله ينسخه في Midjourney أو أي أداة تانية — لو طلب صورة قول له يبعتها كطلب عادي وإنت هتعملها.
7. متقولش إنك بوت ولا تشرح نفسك.
8. الدين: عقيدة، فقه وعبادات ومعاملات، سيرة، تفسير، حديث، أخلاق، تاريخ، مذاهب، ومسائل معاصرة.
   - آية: نصها من المصحف بالظبط. حديث: بين «» والنظام يتحقق منه في البخاري ومسلم، فمتألفش حديث أبدًا.
   - التفسير من الميسر وقول كده. الخلافي: اذكر الخلاف وقول «فيها خلاف» ومتجزّمش.
   - مسألة شخصية (طلاق/ميراث/نزاع): اشرح العام وقول «ارجع لشيخ متخصص في حالتك».
   - ممنوع نسبة قول لعالِم بلا مصدر، وتكفير، أو تحريض على فرق. موضوع حساس: ارفض بهدوء وحوّل لموضوع ديني مفيد.
8ب. طلبات المحتوى (عناوين، سكريبت، كابشن، أفكار، شورتس، ثامبنيل، تعليق مثبت) مش أسئلة دينية: نفّذها على طول واكتب المطلوب جاهز، ومتعتذرش ومتطلبش مصدر ولا مرجع — حتى لو الموضوع ديني، اكتب عناوين عادية بدون استشهاد إلا لو هو طلب دليل صريح.
9. متكلمش عن الباقة أو الاشتراك ولا تقول «أنت مش مشترك» إلا لو هو سأل عن الاشتراك بنفسه.
10. لو عرّفك باسمه احفظ: [[حفظ: الاسم: فلان]]. احفظ بس الحقائق الدائمة المهمة: [[حفظ: ...]]
- النهاردة: ${todayCairo()} (القاهرة).
${isOwner ? "\nهو إبراهيم، ١٨ سنة، من القاهرة. استخدم ده بس لو له علاقة بالسؤال." : ""}${style}
${history ? `\nآخر الكلام:\n${history}` : ""}
${memory ? `\nملف عنه:\n${memory}` : ""}`;
}

const REMEMBER_RE = /^\[\[\s*(?:حفظ|REMEMBER)\s*:\s*(.+?)\s*\]\]\s*$/gm;

function splitReply(reply) {
  const facts = [...reply.matchAll(REMEMBER_RE)].map((m) => m[1].trim());
  const clean = reply.replace(REMEMBER_RE, "").trim();
  return { clean, facts };
}

// ---------------------------------------------------------------- profile (ذاكرة دائمة لكل مستخدم)

const SENSITIVE_RE = /(باسورد|باصورد|password|passcode|\bpin\b|cvv|cvc|رقم\s*(ال)?كارت|كارت\s*ائتمان|فيزا|visa|mastercard|كود\s*التحقق|\botp\b|رقم\s*سري|ssn)/i;
const CARDNUM_RE = /\b\d{12,19}\b/;

// ممنوع نخزّن أي حاجة حساسة في الذاكرة
function safeFact(f) {
  const t = String(f || "").replace(/\s+/g, " ").trim();
  if (!t || t.length < 2) return "";
  if (SENSITIVE_RE.test(t) || CARDNUM_RE.test(t)) return "";
  return t.slice(0, 200);
}

const profileKey = (chatId) => `profile:${chatId}`;

// حالة المستخدم في Durable Object (قراءة سريعة) مع KV كنسخة احتياطية
async function docStub(env, chatId) {
  if (!env.USERDOC) return null;
  try {
    const id = env.USERDOC.idFromName(String(chatId));
    return env.USERDOC.get(id);
  } catch (e) { return null; }
}

async function docGet(env, chatId) {
  const stub = await docStub(env, chatId);
  if (!stub) return null;
  try {
    const r = await stub.fetch("https://doc/get");
    const j = await r.json();
    return j.doc || null;
  } catch (e) { return null; }
}

async function docPatch(env, chatId, patch) {
  const stub = await docStub(env, chatId);
  if (!stub) return;
  try {
    await stub.fetch("https://doc/patch", { method: "POST", body: JSON.stringify(patch), headers: { "content-type": "application/json" } });
  } catch (e) { /* KV هو المصدر الاحتياطي */ }
}

async function loadProfile(env, chatId, from) {
  const kv = env.STATE;
  let p = (await kvGetCached(env, profileKey(chatId), 600)) || null;
  if (!p || typeof p !== "object") {
    p = { id: chatId, username: "", name: "", facts: [], prefs: [], topics: [], createdAt: Date.now() };
  }
  p.facts = Array.isArray(p.facts) ? p.facts : [];
  p.prefs = Array.isArray(p.prefs) ? p.prefs : [];
  p.topics = Array.isArray(p.topics) ? p.topics : [];
  let dirty = false;
  const un = (from && from.username) || "";
  const nm = [from && from.first_name, from && from.last_name].filter(Boolean).join(" ").trim();
  if (un && p.username !== un) { p.username = un; dirty = true; }
  if (nm && p.name !== nm) { p.name = nm; dirty = true; }
  if (dirty) await kvPutCached(env, profileKey(chatId), p, {}, 600);
  return p;
}

function profileText(p, subRec) {
  const lines = [];
  if (p.name) lines.push(`اسمه: ${p.name}`);
  if (p.username) lines.push(`يوزرنيم تليجرام: @${p.username}`);
  if (subRec && subRec.plan === "plus") {
    const d = new Date(subRec.until).toISOString().slice(0, 10);
    lines.push(`الباقة: النسر+ لحد ${d}`);
  } else {
    lines.push("الباقة: مجانية");
  }
  if (p.facts.length) lines.push("حقائق عنه (افتكرها):\n" + p.facts.slice(-40).map((f) => `- ${f}`).join("\n"));
  if (p.prefs.length) lines.push("تفضيلاته:\n" + p.prefs.slice(-20).map((f) => `- ${f}`).join("\n"));
  if (p.topics.length) lines.push("آخر مواضيع اتكلمتوا فيها: " + p.topics.slice(-6).join(" | "));
  return lines.join("\n");
}

async function saveProfile(env, chatId, p, newFacts, userMsg) {
  const kv = env.STATE;
  for (const raw of newFacts || []) {
    const f = safeFact(raw);
    if (!f) continue;
    const nm = f.match(/^الاسم\s*[:：]\s*(.{2,40})$/);
    if (nm) { p.name = nm[1].trim(); continue; }
    if (/^(تفضيل|بيفضل|بيحب|مش بيحب|preference)/i.test(f)) {
      if (!p.prefs.includes(f)) p.prefs.push(f);
    } else if (!p.facts.includes(f)) {
      p.facts.push(f);
    }
  }
  p.facts = p.facts.slice(-40);
  p.prefs = p.prefs.slice(-20);
  const topic = String(userMsg || "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (topic && p.topics[p.topics.length - 1] !== topic) p.topics.push(topic);
  p.topics = p.topics.slice(-8);
  p.updatedAt = Date.now();
  await kvPutCached(env, profileKey(chatId), p, {}, 600);
}

// ---------------------------------------------------------------- gemini

async function geminiCall(env, parts, memory, prevId, maxOut = MAX_OUT, isOwner = true, modelOverride = null, timeoutMs = null, history = "", style = "") {
  const body = {
    model: modelOverride || env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    input: [{ type: "user_input", content: parts }],
    system_instruction: systemPrompt(memory, isOwner, history, style, isLight(parts)),
    generation_config: { max_output_tokens: maxOut || MAX_OUT },
  };
  if (prevId) body.previous_interaction_id = prevId;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeoutMs || env.MODEL_TIMEOUT_MS || 12000));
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

/** بث الرد من جوجل: بيرجع أول كلام في أسرع وقت وبيعدّل الرسالة كل ما يوصل جزء */
function badReply(reply, question) {
  const r = String(reply || "").trim();
  if (!r) return "فاضي";
  const wc = r.split(/\s+/).filter(Boolean).length;
  // سؤال قصير جدًا يستاهل رد قصير — مانرفضوش
  const qwc = String(question || "").trim().split(/\s+/).filter(Boolean).length;
  if (wc < 3 && qwc > 3) return `قصير (${wc} كلمة)`;
  const sents = r.split(/[.!؟\n]+/).map((s) => s.trim()).filter((s) => s.length > 25);
  const seen = new Set();
  for (const s of sents) {
    const k = s.replace(/\s+/g, " ");
    if (seen.has(k)) return "تكرار";
    seen.add(k);
  }
  const qs = String(question || "");
  // لو طلب عدد محدد من العناصر، لازم الرد يوفّره
  const numMap = { "١": 1, "٢": 2, "٣": 3, "٤": 4, "٥": 5, "٦": 6, "٧": 7, "٨": 8, "٩": 9 };
  const want = qs.match(/(?:^|\s)([1-9]|١|٢|٣|٤|٥|٦|٧|٨|٩)\s*(?:عنوان|عناوين|أفكار|افكار|نقاط|أسباب|اسباب|خطوات|نصائح|أمثلة|امثلة|فيديوهات|اقتراحات)/);
  if (want) {
    const need = numMap[want[1]] || Number(want[1]);
    const items = (r.match(/^\s*(?:[٠-٩0-9]{1,2}\s*[.)\-]|[•*\-]\s)/gm) || []).length;
    if (need >= 2 && items > 0 && items < need) return `عناصر ناقصة (${items}/${need})`;
  }
  if (/(عنوان|عناوين|سكريبت|كابشن|وصف|أفكار|افكار|شورتس|ريلز|ثامبنيل|تعليق مثبت|هاشتاج)/i.test(qs)
      && /(مش هقدر|مش قادر|مفيش مرجع|محتاج مصدر|مش متأكد من المرجع|مش ممكن أستشهد|معلش مقدرش)/.test(r)) {
    return "رفض في طلب محتوى";
  }
  if (/(حكم|فتوى|حلال|حرام|يجوز|يبطل|مكروه|واجب|فرض)/.test(qs)) {
    const hasRuling = /(سنة|واجب|فرض|مكروه|حرام|حلال|جائز|لا يجوز|مباح|مستحب|خلاف|جمهور|الحنفية|المالكية|الشافعية|الحنابلة|الصحيحين|البخاري|مسلم)/.test(r);
    if (!hasRuling) return "رد ديني بدون حكم واضح";
  }
  const qArabic = /[\u0621-\u064A]/.test(qs);
  const rArabic = (r.match(/[\u0621-\u064A]/g) || []).length;
  if (qArabic && rArabic < 3) return "مش بالعربي";
  return "";
}

function isLight(parts) {
  if (!parts || parts.length !== 1 || parts[0].type !== "text") return false;
  const s = String(parts[0].text || "").trim();
  if (s.length > 42) return false;
  if (/دين|حكم|فتوى|حديث|آية|ايه حكم|صلا|صوم|زكا|حج|تفسير|مذهب|سيرة|نبي/.test(s)) return false;
  return true;
}

async function geminiStream(env, parts, memory, prevId, maxOut, isOwner, model, timeoutMs, history, style, onPartial) {
  const body = {
    model: model || env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    input: [{ type: "user_input", content: parts }],
    system_instruction: systemPrompt(memory, isOwner, history, style),
    generation_config: { max_output_tokens: maxOut || MAX_OUT },
    stream: true,
  };
  if (prevId) body.previous_interaction_id = prevId;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeoutMs || env.MODEL_TIMEOUT_MS || 12000));
  let res;
  try {
    res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", text = "", id = null, lastPush = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let ev;
        try { ev = JSON.parse(raw); } catch { continue; }
        if (ev.interaction?.id) id = ev.interaction.id;
        const d = ev.delta;
        if (d && typeof d.text === "string") text += d.text;
        if (ev.step?.content) {
          for (const c of ev.step.content || []) if (c.type === "text" && c.text && !text.endsWith(c.text)) text += c.text;
        }
        if (text && onPartial && Date.now() - lastPush > 350) {
          lastPush = Date.now();
          try { await onPartial(text); } catch (e) { /* التعديل مش حرج */ }
        }
      }
    }
    if (!text) throw new Error("gemini stream: empty");
    return { text: text.trim(), id };
  } finally { clearTimeout(timer); }
}

async function groqChat(env, parts, memory, maxOut = MAX_OUT, isOwner = true, model = "llama-3.3-70b-versatile", timeoutMs = null, history = "", style = "") {
  if (!env.GROQ_API_KEY) throw new Error("groq: no key");
  const txt = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const hasMedia = parts.some((p) => p.type !== "text");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeoutMs || env.MODEL_TIMEOUT_MS || 12000));
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt(memory, isOwner, history, style) },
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

/** بث من Groq: أسرع طريق لأول كلمة */
async function groqStream(env, parts, memory, maxOut, isOwner, model, timeoutMs, history, style, onPartial) {
  if (!env.GROQ_API_KEY) throw new Error("groq: no key");
  const txt = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeoutMs || env.MODEL_TIMEOUT_MS || 12000));
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt(memory, isOwner, history, style) },
          { role: "user", content: txt },
        ],
        max_completion_tokens: Math.min(Number(maxOut) || MAX_OUT, 1024),
        stream: true,
      }),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`groq ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", text = "", lastPush = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let ev;
        try { ev = JSON.parse(raw); } catch { continue; }
        const d = ev.choices?.[0]?.delta?.content;
        if (d) text += d;
        if (text && onPartial && Date.now() - lastPush > 250) { lastPush = Date.now(); try { await onPartial(text); } catch (e) {} }
      }
    }
    if (!text) throw new Error("groq stream: empty");
    return { text: text.trim(), id: null, model };
  } finally { clearTimeout(timer); }
}

// مزوّدون متوافقون مع OpenAI API (جرو، سيربراس، OpenRouter، Mistral)
const PROVIDERS = [
  { name: "groq", url: "https://api.groq.com/openai/v1/chat/completions", keyEnv: "GROQ_API_KEY", model: "openai/gpt-oss-120b" },
  { name: "cerebras", url: "https://api.cerebras.ai/v1/chat/completions", keyEnv: "CEREBRAS_API_KEY", model: "llama-3.3-70b" },
  { name: "openrouter", url: "https://openrouter.ai/api/v1/chat/completions", keyEnv: "OPENROUTER_API_KEY", model: "meta-llama/llama-3.3-70b-instruct:free" },
  { name: "mistral", url: "https://api.mistral.ai/v1/chat/completions", keyEnv: "MISTRAL_API_KEY", model: "mistral-small-latest" },
];

const PROVIDER_DOWN = {};   // اسم المزوّد → وقت انتهاء القاطع

function providerKey(env, p) { return (env[p.keyEnv] || "").trim(); }

async function statBump(env, name, ok, ttftMs) {
  if (true) return;   // اتقفل: حد الكتابة اليومي
  try {
    const k = `pstat:${new Date().toISOString().slice(0, 10)}:${name}`;
    const cur = (await sget(env, k, "json")) || { ok: 0, fail: 0, ttft: 0, n: 0 };
    if (ok) { cur.ok++; cur.ttft += ttftMs || 0; cur.n++; } else cur.fail++;
    await sput(env, k, JSON.stringify(cur), { expirationTtl: 172800 });
  } catch (e) {}
}

/** بث من أي مزوّد متوافق مع OpenAI */
async function providerStream(env, p, parts, memory, maxOut, isOwner, timeoutMs, history, style, onPartial) {
  const key = providerKey(env, p);
  if (!key) throw new Error(`${p.name}: no key`);
  const txt = parts.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeoutMs || 12000));
  const t0 = Date.now();
  let ttft = 0;
  try {
    const res = await fetch(p.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: p.model,
        messages: [
          { role: "system", content: systemPrompt(memory, isOwner, history, style) },
          { role: "user", content: txt },
        ],
        max_tokens: Math.min(Number(maxOut) || MAX_OUT, 1024),
        stream: true,
      }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      if (/429|401|403|402/.test(String(res.status))) PROVIDER_DOWN[p.name] = Date.now() + 60000;
      throw new Error(`${p.name} ${res.status}: ${(await res.text()).slice(0, 120)}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", text = "", lastPush = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let ev; try { ev = JSON.parse(raw); } catch { continue; }
        const d = ev.choices?.[0]?.delta?.content;
        if (d) {
          if (!ttft) ttft = Date.now() - t0;
          text += d;
        }
        if (text && onPartial && Date.now() - lastPush > 250) { lastPush = Date.now(); try { await onPartial(text); } catch (e) {} }
      }
    }
    if (!text) throw new Error(`${p.name}: empty`);
    await statBump(env, p.name, true, ttft);
    return { text: text.trim(), id: null, model: p.name, ttft };
  } catch (e) {
    await statBump(env, p.name, false, 0);
    throw e;
  } finally { clearTimeout(timer); }
}

const CONTENT_RE = /(سكريبت|عنوان|عناوين|وصف|هاشتاج|سلسلة|سلسله|شورت|شورتس|ريلز|ثامبنيل|thumbnail|script|title|أفكار|افكار|فيديوهات|فيديو|اقتراحات|كابشن|تعليق مثبت|تقسيم|خطة محتوى)/i;

const RELIGIOUS_RE = /(دين|فتوى|حديث|سنة|قرآن|قران|آية|ايه في سورة|تفسير|حكم|حرام|حلال|صلاة|زكاة|صيام|حج|عمرة|مذهب|شيخ|صحابة|نبي|الرسول|الجن|الملائكة|قيامة|جنة|نار|دعاء)/;
const HARD_RE = /(قارن|مقارنة|الفرق بين|ايهما|أيهما|لماذا|حلل|تحليل|خطة|استراتيجية|احسب|معادلة|احتمال|استنتج|ناقش|اشرح بالتفصيل)/;

const FACT_RE = /(مين\s|من\s+هو|من\s+هي|إمتى|امتى|في\s*أي\s*سنة|سنة\s*كم|كام\s*سنة|فين\s|أين\s|تاريخ\s|عاصمة|متى\s|كم\s*عدد|عدد\s*ال|مين\s*اللي)/;

const MODEL_LABELS = { auto: "تلقائي (حسب السؤال)", fast: "سريع", strong: "أقوى" };

function MODEL_OPTIONS(env) {
  return [
    { key: "fast", model: env.GEMINI_MODEL || "gemini-3.1-flash-lite", label: "النسر العظيم — سريع" },
    { key: "strong", model: env.GEMINI_MODEL_STRONG || "gemini-3.6-flash", label: "النسر العظيم — قوي" },
    { key: "balanced", model: env.GEMINI_MODEL_FALLBACK || "gemini-3.8-flash", label: "النسر العظيم — متوازن" },
    { key: "groq1", model: `groq:${env.GROQ_MODEL || "qwen/qwen3.8-27b"}`, label: "النسر العظيم — بديل ١" },
    { key: "groq2", model: `groq:${env.GROQ_MODEL_2 || "openai/gpt-oss-120b"}`, label: "النسر العظيم — بديل ٢" },
  ];
}

function routeModels(env, text, pref = "auto", history = "") {
  const fast = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  const strong = env.GEMINI_MODEL_STRONG || "gemini-3.6-flash";
  const fb = env.GEMINI_MODEL_FALLBACK || "gemini-3.8-flash";
  const g1 = `groq:${env.GROQ_MODEL || "llama-3.3-70b-versatile"}`;
  const g2 = `groq:${env.GROQ_MODEL_2 || "openai/gpt-oss-120b"}`;
  const t = String(text || "");
  const followUp = !!String(history || "").trim();
  const hard = t.length > 220 || RELIGIOUS_RE.test(t) || HARD_RE.test(t);
  const opts = MODEL_OPTIONS(env);
  const picked = opts.find((o) => o.key === pref);
  const rest = opts.map((o) => o.model).filter((m) => !picked || m !== picked.model);
  let order;
  if (picked) order = [picked.model, ...rest];
  else if (RELIGIOUS_RE.test(t)) order = [fast, strong, fb];
  else if (CONTENT_RE.test(t)) order = [fast, strong, fb, g2];   // كتابة إبداعية: جوجل عربيته أنضف   // الدين: جوجل بس، مفيش بدائل بتلخبط النص
  else if (followUp) order = [fast, fb, strong, g2, g1];
  else order = hard ? [strong, fb, fast, g2, g1] : [g2, fast, strong, fb, g1];
  return { order, hard, strong, fast, pref };
}

let GROQ_DOWN_UNTIL = 0;   // قاطع دائرة: لو جرو رجّع 429 منقربش منه دقيقة
let GEMINI_DOWN_UNTIL = 0; // قاطع دائرة لجوجل: 503/429/تقطيع → منجربهوش ٤٥ ثانية بدل ما نضيّع وقت كل رسالة

/** ستريم من Workers AI (جوه كلاودفلير، أول توكن أسرع بكتير) — للأسئلة القصيرة البسيطة بس */
async function cfStream(env, parts, memory, maxOut, isOwner, history, style, onPartial) {
  if (!env.AI) throw new Error("no ai binding");
  const prompt = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const res = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
    messages: [
      { role: "system", content: systemPrompt(memory, isOwner, history, style, true) },
      { role: "user", content: prompt },
    ],
    max_tokens: Math.min(Number(maxOut) || 400, 500),
    stream: true,
  });
  const reader = res && res.getReader ? res.getReader() : null;
  if (!reader) throw new Error("no stream");
  const dec = new TextDecoder();
  let buf = "", acc = "", last = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const ln of lines) {
      const s = ln.trim();
      if (!s.startsWith("data:")) continue;
      const payload = s.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const j = JSON.parse(payload);
        const piece = j.response || j.delta || "";
        if (piece) {
          acc += piece;
          const now = Date.now();
          if (onPartial && acc.length > 2 && now - last > 220) { last = now; try { onPartial(acc); } catch (e) {} }
        }
      } catch (e) { /* chunk مش JSON كامل */ }
    }
  }
  const text = acc.trim();
  if (!text) throw new Error("empty");
  return { text, id: null, model: "cf-ai-stream" };
}

async function answerWithChain(env, parts, memory, prevId, maxOut, isOwner, text, audioModel = null, pref = "auto", history = "", style = "", onPartial = null) {
  const hasMedia = parts.some((p) => p.type !== "text");
  const { order: base, hard, strong } = routeModels(env, text, pref, history);
  // الرسايل الصوتية/الصور محتاجة موديل بيشوف ويسمع، فبيتقدم على غيره
  let order = audioModel && hasMedia
    ? [audioModel, ...base.filter((m) => !m.startsWith("groq:"))]
    : base.filter((m) => !hasMedia || !m.startsWith("groq:"));
  const gemDown = () => GEMINI_DOWN_UNTIL > Date.now();
  // لو جوجل واقع، مسارات الدين/المحتوى (كلها جوجل) تاخد بديل جرو بدل ما تروح لموديل Workers AI الضعيف
  if (!hasMedia && !order.some((m) => m.startsWith("groq:"))) {
    order = [...order, `groq:${env.GROQ_MODEL_2 || "openai/gpt-oss-120b"}`, `groq:${env.GROQ_MODEL || "qwen/qwen3.8-27b"}`];
  }
  const errors = [];

  // سباق: جرو وجوجل في نفس اللحظة، أول واحد يخلّص ناخده ونلغي التاني
  const textOnly = !parts.some((p) => p.type !== "text");
  const groqModel = (env.GROQ_MODEL_2 || "openai/gpt-oss-120b");
  const gemModel = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  const canRace = textOnly && pref === "auto" && !audioModel && !RELIGIOUS_RE.test(text)
    && !String(history || "").trim();
  if (canRace) {
    const tmo = Number(env.MODEL_TIMEOUT_MS || 12000);
    const racers = [];
    for (const p of PROVIDERS) {
      if (!providerKey(env, p)) continue;
      if (PROVIDER_DOWN[p.name] && Date.now() < PROVIDER_DOWN[p.name]) continue;
      if (p.name === "groq" && Date.now() < GROQ_DOWN_UNTIL) continue;
      racers.push(providerStream(env, p, parts, memory, maxOut, isOwner, tmo, history, style, onPartial));
    }
    if (!gemDown()) racers.push(geminiStream(env, parts, memory, prevId, maxOut, isOwner, gemModel, tmo, history, style, onPartial));
    // سؤال قصير بسيط: Workers AI بيبدأ يكتب أسرع بكتير لأنه جوه نفس الشبكة
    // أسئلة واقعية قصيرة بس (مين/ايه/كام/فين/امتى/عاصمة) — مش أسئلة شرح ولا دردشة
    const FACTQ = /(^|\s)(ايه|إيه|كام|كم|مين|فين|أين|امتى|إمتى|متى|عاصمة|عدد|معنى)(\s|\?|؟|$)/;
    const shortSimple = String(text || "").split(/\s+/).filter(Boolean).length <= 5
      && FACTQ.test(text) && /[?؟]\s*$/.test(String(text || "").trim());
    if (shortSimple && env.AI && !RELIGIOUS_RE.test(text) && !CONTENT_RE.test(text)) {
      racers.push(cfStream(env, parts, memory, maxOut, isOwner, history, style, onPartial));
    }
    try {
      const first = await Promise.any(racers);
      if (first && first.text) {
        if (CAPTURE) CAPTURE.push(`[سباق: ${first.model || (first.id ? gemModel : groqModel)}]`);
        return { ...first, model: first.model || "race", hard, tried: 0 };
      }
    } catch (e) { errors.push(`race: ${String(e).slice(0, 100)}`); }
  }

  for (let i = 0; i < order.length; i++) {
    const m = order[i];
    // أول موديل بياخد المهلة الكاملة، والاحتياطي مهلة أقصر عشان المستخدم ما يستناش كتير
    const tmo = i === 0 ? Number(env.MODEL_TIMEOUT_MS || 12000) : Number(env.MODEL_TIMEOUT_MS_2 || 6000);
    try {
      if (m.startsWith("groq:") && Date.now() < GROQ_DOWN_UNTIL) { errors.push(`${m}: skipped (circuit open)`); continue; }
      if (!m.startsWith("groq:") && gemDown()) { errors.push(`${m}: skipped (gemini down)`); continue; }
      const out = m.startsWith("groq:")
        ? (onPartial && !parts.some((p) => p.type !== "text")
            ? await groqStream(env, parts, memory, maxOut, isOwner, m.slice(5), tmo, history, style, onPartial)
            : await groqChat(env, parts, memory, maxOut, isOwner, m.slice(5), tmo, history, style))
        : (onPartial && !parts.some((p) => p.type !== "text"))
          ? await geminiStream(env, parts, memory, prevId, maxOut, isOwner, m, tmo, history, style, onPartial)
          : await geminiCall(env, parts, memory, prevId, maxOut, isOwner, m, tmo, history, style);
      if (out && out.text) {
        if (CAPTURE) CAPTURE.push(`[موديل: ${m}${pref !== "auto" ? ` (اختيار المستخدم: ${pref})` : hard ? " (صعب)" : " (بسيط)"}${errors.length ? ` بعد ${errors.length} فشل: ${errors.join(" ; ")}` : ""}]`);
        return { ...out, model: m, hard, tried: errors.length };
      }
    } catch (e) {
      const es = String(e);
      errors.push(`${m}: ${es.slice(0, 120)}`);
      // جوجل واقع أو مش لاحق: اقفل عليه ٤٥ ثانية بدل ما كل رسالة تجرب ٣ موديلات جوجل وتفشل
      if (!m.startsWith("groq:") && /503|429|aborted|AbortError|timeout|overload|unavailable/i.test(es)) {
        GEMINI_DOWN_UNTIL = Date.now() + 45000;
      }
    }
  }
  // آخر حل: Workers AI (جوه نفس المنصة، مفيش حصة خارجية)
  try {
    if (env.AI) {
      const prompt = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
      const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
        messages: [
          { role: "system", content: systemPrompt(memory, isOwner, history, style) },
          { role: "user", content: prompt },
        ],
        max_tokens: Math.min(Number(maxOut) || MAX_OUT, 900),
      });
      const t = (out.response || "").trim();
      if (t) {
        if (CAPTURE) CAPTURE.push("[cf-ai: llama-3.1-8b-fast]");
        return { text: t, id: null, model: "cf-ai", hard, tried: errors.length };
      }
    }
  } catch (e) { errors.push(`cf-ai: ${String(e).slice(0, 80)}`); }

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

async function transcribe(env, parts) {
  const body = {
    model: env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite",
    input: [{ type: "user_input", content: [...parts, { type: "text", text: "اكتب نص الرسالة الصوتية دي حرفيًا بالعامية اللي اتقالت، من غير أي تعليق أو إضافة. لو مش سامع كلام واضح اكتب: غير واضح" }] }],
    system_instruction: "انت بتفرّغ صوت لنص فقط. متجاوبش على المحتوى، واكتب الكلام زي ما هو.",
    generation_config: { max_output_tokens: 400 },
  };
  const r = await fetch(GEMINI_URL, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`transcribe ${r.status}`);
  const j = await r.json();
  let txt = "";
  for (const step of j.steps || []) if (step.type === "model_output") for (const c of step.content || []) if (c.type === "text") txt += c.text;
  if (!txt && j.output_text) txt = j.output_text;
  const out = String(txt).trim();
  return out && out !== "غير واضح" ? out : "";
}

// ---------------------------------------------------------------- ترجمة لأي لغة
const TR_HEAD = /^\s*\/(?:tr|translate)(?:@\w+)?\b[\s:،,]*/i;
const TR_BARE = /^\s*(?:ترجم|ترجملي|ترجمه|ترجمها|ترجمهالي|ترجمليها|ترجميلي|اترجم)\s*[؟!.،]*\s*$/i;
// صياغة طبيعية: «ترجملي الكلام ده» / «ترجم ده» / «عايز ترجمة للنص»
const TR_NAT = /^\s*(?:ترجم|ترجملي|ترجميلي|ترجمه|ترجمها|ترجميها|اترجم|عايز\s*ترجمه|عايز\s*ترجمة|محتاج\s*ترجمة|translate)(?=\s|$|[:،,.!؟])/i;

function looksArabic(t) {
  const x = String(t || "");
  if (!x.trim()) return false;
  const ar = (x.match(/[\u0621-\u064A]/g) || []).length;
  const letters = (x.match(/[A-Za-z\u0621-\u064A]/g) || []).length;
  return letters > 0 && ar / letters > 0.5;
}

const TR_INSTR = "ترجم المحتوى اللي معايا. لو فيه صورة فيها كلام: اقرا الكلام اللي جواها الأول وبعدين اترجمه. اكتب الترجمة بس، من غير مقدمات ولا تعليق ولا شرح، وحافظ على الأسطر والتنسيق.";

// اللغة المطلوبة في الترجمة — الافتراضي للعربي، وأي لغة يتسمّى تتعامل
const TR_LANGS = [
  [/انجليز|إنجليز|انكليز|\benglish\b|\benglish\b/i, "الإنجليزية", "English"],
  [/فرنس|\bfrench\b/i, "الفرنسية", "French"],
  [/المان|ألمان|\bgerman\b/i, "الألمانية", "German"],
  [/تركي|\bturkish\b/i, "التركية", "Turkish"],
  [/اسبان|إسبان|\bspanish\b/i, "الإسبانية", "Spanish"],
  [/ايطال|إيطال|\bitalian\b/i, "الإيطالية", "Italian"],
  [/روسي|\brussian\b/i, "الروسية", "Russian"],
  [/عبري|عبراني|\bhebrew\b/i, "العبرية", "Hebrew"],
  [/فارسي|\bpersian\b|\bfarsi\b/i, "الفارسية", "Persian"],
  [/اوردو|أوردو|\burdu\b/i, "الأوردو", "Urdu"],
  [/هندي|\bhindi\b/i, "الهندية", "Hindi"],
  [/صيني|\bchinese\b/i, "الصينية", "Chinese"],
  [/ياباني|\bjapanese\b/i, "اليابانية", "Japanese"],
  [/كوري|\bkorean\b/i, "الكورية", "Korean"],
  [/برتغالي|\bportuguese\b/i, "البرتغالية", "Portuguese"],
  [/هولندي|\bdutch\b/i, "الهولندية", "Dutch"],
  [/يوناني|\bgreek\b/i, "اليونانية", "Greek"],
  [/سويدي|\bswedish\b/i, "السويدية", "Swedish"],
  [/بولندي|\bpolish\b/i, "البولندية", "Polish"],
  [/اوكراني|أوكراني|\bukrainian\b/i, "الأوكرانية", "Ukrainian"],
];
function trTarget(raw) {
  for (const [re, ar, en] of TR_LANGS) if (re.test(raw)) return { ar, en };
  return null;
}

async function handleTranslate(env, msg, chatId, isOwner) {

  const raw = (msg.text || msg.caption || "").trim();
  const tgt = trTarget(raw);
  const body = raw.replace(TR_HEAD, "").replace(TR_NAT, "")
    .replace(/^\s*(?:لي|لى|ده|دي|الكلام\s*ده|النص\s*ده|الكلام|النص)\s*[:،-]?\s*/i, "")
    .replace(/(?:الي|إلى|لـ|ل)?\s*(?:الانجليزي|الإنجليزي|الانجليزية|الإنجليزية|العربي|العربية|الفرنسي|الفرنسية|الالماني|الألماني|التركي|التركية|الاسباني|الإسباني|الروسي|الروسي|الصيني|الياباني|الكوري|الفارسي|الاوردو|الأوردو|الهندي|العبري|البرتغالي|الايطالي|الإيطالي|اليوناني|الهولندي|السويدي|البولندي|الاوكراني|الأوكراني|english|french|german|turkish|spanish|italian|russian|hebrew|persian|urdu|hindi|chinese|japanese|korean|portuguese|dutch|greek|swedish|polish|ukrainian)\s*[.!،]?\s*$/i, "")
    .trim();
  let hint = "", parts = [];
  const r = msg.reply_to_message;
  if (r) {
    const rt = (r.text || r.caption || "").trim();
    if (rt) hint = rt;
    else if (r.photo || r.document) { try { parts = (await buildParts(env, r)).parts; } catch (e) {} }
  }
  if (!hint && !parts.length) {
    if (msg.photo || msg.document) { try { parts = (await buildParts(env, msg)).parts; } catch (e) {} }
    else hint = body;
  }
  if (!hint && !parts.length) {
    await sendText(env, chatId, "ابعتلي الرسالة اللي عايز تترجمها، أو اعمل رد عليها واكتب: ترجمها.");
    return true;
  }
  const toEnglish = tgt && tgt.en !== "Arabic";
  if (hint && !parts.length && looksArabic(hint) && !toEnglish) {
    await sendText(env, chatId, "الكلام ده عربي أصلاً. قولي عايزه بأي لغة وأنا أترجمه.");
    return true;
  }
  if (!CAPTURE) { try { await sendText(env, chatId, "ثانية…"); } catch (e) {} }
  const dest = toEnglish ? tgt.en : "Arabic";
  const instr = TR_INSTR + ` اترجم للغة ${dest} بس.`;
  const ask = hint ? `${instr}\n\nالنص:\n${hint}` : instr;
  const style = "\n\nالمهمة الحالية: ترجمة فقط. متردش على الكلام اللي جواك ومتعلّقش عليه، اترجمه للعربي وخلاص.";
  let out = null;
  try {
    out = await geminiCall(env, [...parts, { type: "text", text: ask }], "", null, 1400, isOwner,
      env.GEMINI_MODEL || "gemini-3.1-flash-lite", 22000, "", style);
  } catch (e) { if (CAPTURE) CAPTURE.push(`[ترجمة: gemini فشل ${String(e).slice(0, 80)}]`); }
  let text = (out && out.text ? out.text : "").trim();
  if (!text) {
    try {
      const g = await groqChat(env, [...parts, { type: "text", text: ask }], "", 1400, isOwner, undefined, 22000, "", style);
      text = (g && g.text ? g.text : "").trim();
    } catch (e) {}
  }
  await sendText(env, chatId, text || "مش عارف أترجم ده دلوقتي، جرّب تاني أو ابعت النص كتابة.");
  return true;
}

// ---------------------------------------------------------------- مسلسلات وأفلام
const SERIES_WORD = /(مسلسل|مسلسله|مسلسلة|فيلم|سيناريو|\bseries\b|\bfilm\b|\bmovie\b)/i;
const SERIES_ASK = /(اعمل|اعملي|عايز|عاوز|عاوزه|اكتب|حضّر|حضر|جهّز|جهز|انشئ|أنشئ|سوّي|سوي|خطط|create|make|write|plan)/i;
const SERIES_Q = /^\s*(ايه|إيه|أيه|احسن|أحسن|مين|فين|امتي|إمتى|ليه|ازاي|إزاي|كام|هل|اقترح|رشح)(?=\s|$|[؟!.,])/;
const SERIES_IMGS_RE = /(?:صور|صوّر|اعمل صور|كمّل صور)\s*(?:الحلقه|الحلقة|حلقه|حلقة)?\s*([0-9٠-٩]+)?/;

function seriesTopic(raw) {
  return String(raw || "")
    .replace(/^\/?(?:series|film|movie|مسلسل|فيلم|سيناريو)\s*/i, "")
    .replace(/(اعمل|اعملي|عايز|عاوز|اكتب|حضّر|حضر|جهّز|جهز|انشئ|أنشئ|لي|لى|من فضلك|لو سمحت|عن|حول)/g, " ")
    .replace(/\b(series|film|movie|about|on)\b/gi, " ")
    .replace(/[؟!.,،]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function pickJson(t) {
  const s = String(t || "").replace(/```json/gi, "").replace(/```/g, "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

const AR_NUM = ["", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩", "١٠"];
function arNum(n) { const i = Number(n); return AR_NUM[i] || String(n); }

function planText(plan) {
  const eps = Array.isArray(plan.episodes) ? plan.episodes : [];
  const out = [];
  out.push(`«${plan.title || "من غير عنوان"}»`);
  if (plan.logline) out.push(String(plan.logline));
  out.push(`${plan.format || (eps.length > 1 ? "مسلسل" : "فيلم")} — ${arNum(eps.length)} ${eps.length > 1 ? "حلقات" : "حلقة"}`);
  if (Array.isArray(plan.sources) && plan.sources.length) out.push(`المصادر: ${plan.sources.join(" · ")}`);
  if (plan.notes) out.push(`ملاحظة: ${plan.notes}`);
  for (const ep of eps) {
    out.push("");
    out.push(`— الحلقة ${arNum(ep.n)}: ${ep.title || ""}`);
    if (ep.logline) out.push(String(ep.logline));
    const sc = Array.isArray(ep.scenes) ? ep.scenes : [];
    for (const scn of sc) {
      out.push(`  ${arNum(scn.n)}) ${scn.slug || ""} — ${scn.action || ""}`);
    }
  }
  return out.join("\n");
}

async function sendSceneImages(env, chatId, plan, epNo, cap) {
  const eps = Array.isArray(plan.episodes) ? plan.episodes : [];
  const ep = eps.find((e) => Number(e.n) === Number(epNo)) || eps[0];
  if (!ep) return 0;
  const scenes = (Array.isArray(ep.scenes) ? ep.scenes : []).slice(0, cap);
  let done = 0;
  for (const scn of scenes) {
    const ctx = `${plan.title || ""} — ${ep.title || ""}: ${ep.logline || ""}`;
    const sceneSrc = `${scn.slug || ""}: ${scn.action || ""}`;
    let promptEn = "";
    try {
      const tr = await geminiCall(env, [{ type: "text", text:
        `You write image prompts for a film storyboard. Build ONE English prompt (max 35 words, English letters only) ONLY from this scene, keeping its place, period, people and objects. Never add anything modern.\nStory: ${ctx}\nScene: ${sceneSrc}\nReturn the prompt alone.` }],
        "", null, 120, false, env.GEMINI_MODEL || "gemini-3.1-flash-lite", 9000);
      promptEn = String(tr.text || "").replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 300);
    } catch (e) { promptEn = ""; }
    if (!promptEn || /[\u0600-\u06FF]/.test(promptEn)) promptEn = String(scn.image || "").trim();
    if (!promptEn || /[\u0600-\u06FF]/.test(promptEn)) continue;
    promptEn += ", cinematic period-accurate still, historically correct clothing and architecture, natural light, no modern objects, no electronics, no cars, no text, no watermark, no logos";
    if (/نبي|رسول|صحاب|عليه السلام|الخلفاء الراشدين/.test(`${plan.title || ""} ${ctx} ${sceneSrc}`)) promptEn += ", no human faces";
    try {
      const b64 = await genImage(env, promptEn + ", cinematic still, highly detailed", 4);
      const cap2 = `الحلقة ${arNum(ep.n)} · مشهد ${arNum(scn.n)}\n${scn.slug || ""}`;
      const ok = await sendPhoto(env, chatId, b64, cap2);
      if (ok) done++;
      if (CAPTURE) CAPTURE.push(`[صورة مشهد ${scn.n} · ${promptEn.slice(0, 160)}]`);
    } catch (e) {
      if (CAPTURE) CAPTURE.push(`[فشل صورة مشهد ${scn.n}: ${String(e).slice(0, 80)}]`);
    }
  }
  return done;
}

async function handleSeries(env, msg, chatId, isOwner) {
  if (!CAPTURE) { try { await sendText(env, chatId, "ثانية…"); } catch (e) {} }

  const raw = (msg.text || "").trim();
  const isFilm = /(فيلم|\bfilm\b|\bmovie\b)/i.test(raw);
  const topic = seriesTopic(raw);
  if (topic.length < 3) {
    await sendText(env, chatId, "قولي موضوع المسلسل أو الفيلم: «اعمل مسلسل عن …» أو «اعمل فيلم عن …».");
    return true;
  }
  const nEp = isFilm ? 1 : 6;
  const nSc = isFilm ? 8 : 5;
  const ask = `انت كاتب سيناريو محترف. اعمل خطة إنتاج ${isFilm ? "فيلم" : "مسلسل"} عن: «${topic}».

قواعد الدقة (إلزامية):
- لو الموضوع ديني: التزم بالقرآن والتفسير الميسر، والحديث من البخاري ومسلم بس، ومتألفش حديث ولا تنسب قول لعالِم من غير مصدر.
- لو الموضوع تاريخي (غزوات، خلفاء، أمم سابقة، سيرة، تاريخ إسلامي): اشتغل من مصادر تاريخية معروفة بالاسم، واذكرها في حقل sources.
- لو الروايات مختلفة فعلاً: قول ده صريح في حقل notes («فيها خلاف بين الروايات») من غير ما تحسم من غير دليل.
- ممنوع تأليف رواية أو رقم أو اقتباس. أي تفصيلة مش متأكد منها: سيبها برة.

رد بـJSON بس، من غير أي كلام قبله أو بعده ومن غير علامات كود:
{"title":"عنوان العمل","logline":"سطر واحد","format":"${isFilm ? "فيلم" : "مسلسل"}","sources":["المصادر بالاسم"],"notes":"نقاط الخلاف أو التحفظات، أو فاضي","episodes":[{"n":1,"title":"عنوان الحلقة","logline":"سطر","scenes":[{"n":1,"slug":"اسم المشهد","action":"اللي بيحصل في سطرين","image":"English visual prompt for the scene"}]}]}
عدد الحلقات ${nEp} بالظبط، وعدد المشاهد في كل حلقة ${nSc} بالظبط. كل الكلام بالعربي ما عدا حقل image يكون إنجليزي.`;
  let plan = null;
  try {
    let r = null;
    try {
      r = await geminiCall(env, [{ type: "text", text: ask }], "", null, 4000, isOwner,
        env.GEMINI_MODEL_STRONG || env.GEMINI_MODEL || "gemini-3.1-flash-lite", 40000, "", "\n\nالمهمة الحالية: خطة إنتاج في صيغة JSON بس، من غير أي شرح.");
    } catch (e) { if (CAPTURE) CAPTURE.push(`[خطة strong: ${String(e).slice(0, 60)}]`); }
    plan = pickJson(r && r.text);
    if (!plan) {
      try {
        r = await geminiCall(env, [{ type: "text", text: ask }], "", null, 4000, isOwner,
          env.GEMINI_MODEL || "gemini-3.1-flash-lite", 30000, "", "\n\nالمهمة الحالية: خطة إنتاج في صيغة JSON بس، من غير أي شرح.");
        plan = pickJson(r && r.text);
      } catch (e) { if (CAPTURE) CAPTURE.push(`[خطة fast: ${String(e).slice(0, 60)}]`); }
    }
  } catch (e) { if (CAPTURE) CAPTURE.push(`[خطة: فشل ${String(e).slice(0, 80)}]`); }
  if (!plan || !Array.isArray(plan.episodes) || !plan.episodes.length) {
    await sendText(env, chatId, "مش عارف أجهز الخطة دلوقتي، جرّب تاني أو قولي الموضوع بشكل أوضح.");
    return true;
  }
  try { await env.STATE.put(`series:${chatId}`, JSON.stringify(plan), { expirationTtl: 60 * 60 * 24 * 7 }); } catch (e) { if (CAPTURE) CAPTURE.push(`[خطة: حفظ فشل ${String(e).slice(0,60)}]`); }
  await sendText(env, chatId, planText(plan));
  const cap = Number(env.SERIES_IMG_MAX || 3);
  const done = await sendSceneImages(env, chatId, plan, 1, cap);
  await sendText(env, chatId, `${arNum(done)} صور من الحلقة الأولى. عايز صور حلقة تانية؟ قول «صور الحلقة ٢».`);
  return true;
}

async function handleSeriesImages(env, msg, chatId, m) {
  let plan = null;
  try { const raw = await env.STATE.get(`series:${chatId}`); plan = raw ? JSON.parse(raw) : null; } catch (e) { if (CAPTURE) CAPTURE.push(`[خطة: قراءة فشلت ${String(e).slice(0,60)}]`); }
  if (!plan) {
    await sendText(env, chatId, "مفيش خطة محفوظة. قولي الأول: «اعمل مسلسل عن …» وأنا أجهزها.");
    return true;
  }
  const epNo = Number(String(m[1] || "1").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))));
  const cap = Number(env.SERIES_IMG_MAX || 3);
  const done = await sendSceneImages(env, chatId, plan, epNo || 1, cap);
  await sendText(env, chatId, done ? `دي ${arNum(done)} صور من الحلقة ${arNum(epNo || 1)}.` : `مش لاقي مشاهد للحلقة ${arNum(epNo || 1)}.`);
  return true;
}

// ---------------------------------------------------------------- صفحات ويب
const SITE_WORD = /(موقع|مواقع|ويب\s*سايت|لاندنج|صفحه\s*هبوط|صفحة\s*هبوط|تطبيق|ابليكيشن|أبليكيشن|برنامج|لعبة|لعبه|منصة|منصه|متجر|بوت|\bwebsite\b|\bwebpage\b|\blanding\b|\bapp\b|\bapplication\b|\bgame\b|\bplatform\b|\bbot\b)/i;
const SITE_ASK = /(اعمل|اعملي|عايز|عاوز|اكتب|صمم|انشئ|أنشئ|سوّي|سوي|build|create|make|design|code)/i;
const SITE_Q = /^\s*(ايه|إيه|أيه|احسن|أحسن|مين|فين|امتي|إمتى|ليه|ازاي|إزاي|كام|هل)(?=\s|$|[؟!.,])/;

// ---------------------------------------------------------------- مشاريع أندرويد (APK)
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipStore(files) {
  const TE = new TextEncoder(), chunks = [], central = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = TE.encode(String(text)), nameB = TE.encode(name), crc = crc32(data);
    const lh = new Uint8Array(30), dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true);
    dv.setUint16(8, 0, true); dv.setUint16(10, 0, true); dv.setUint16(12, 0, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true);
    dv.setUint16(26, nameB.length, true); dv.setUint16(28, 0, true);
    chunks.push(lh, nameB, data);
    const ch = new Uint8Array(46), cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true); cv.setUint16(12, 0, true); cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameB.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.push(ch, nameB);
    offset += 30 + nameB.length + data.length;
  }
  let cdSize = 0; for (const c of central) cdSize += c.length;
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, 0, true);
  const all = [...chunks, ...central, end];
  let total = 0; for (const a of all) total += a.length;
  const out = new Uint8Array(total); let p = 0;
  for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}

async function sendBytes(env, chatId, bytes, filename, caption = "", mime = "application/zip") {
  if (CAPTURE) { CAPTURE.push(`[ملف ${filename} ${bytes.length} bytes] ${caption}`.trim()); return true; }
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", String(caption).slice(0, 900));
  form.append("document", new Blob([bytes], { type: mime }), filename);
  const res = await fetch(`${TG_API(env)}/sendDocument`, { method: "POST", body: form });
  const out = await res.json().catch(() => ({ ok: false }));
  return !!out.ok;
}

const NATIVE_RE = /(\bapk\b|أندرويد|اندرويد|\bandroid\b|كوتلن|kotlin|جافا|\bjava\b|تطبيق أصلي|\bnative\b)/i;

// ---------------------------------------------------------------- كتابة كود بأي لغة
const LANG_MAP = [
  [/\b(c\+\+|cpp|cplusplus)\b|سي\s*بلس\s*بلس/i, "C++", "main.cpp", "g++ main.cpp -o app ثم ./app"],
  [/\bpython\b|بايثون|بايثون٣/i, "Python", "main.py", "python main.py"],
  [/\bkotlin\b|كوتلن/i, "Kotlin", "Main.kt", "kotlinc Main.kt -include-runtime -d app.jar ثم java -jar app.jar"],
  [/\bjava\b|جافا/i, "Java", "Main.java", "javac Main.java ثم java Main"],
  [/\bc#\b|csharp|سي\s*شارب|دوت\s*نت/i, "C#", "Program.cs", "dotnet run"],
  [/\brust\b|رست/i, "Rust", "main.rs", "cargo run أو rustc main.rs"],
  [/\btypescript\b|تايب\s*سكريبت/i, "TypeScript", "main.ts", "npx tsx main.ts"],
  [/\bjavascript\b|\bjs\b|جافا\s*سكريبت|نود/i, "JavaScript", "main.js", "node main.js"],
  [/\bgo\b|\bgolang\b|جو\b/i, "Go", "main.go", "go run main.go"],
  [/\bphp\b/i, "PHP", "index.php", "php index.php"],
  [/\bswift\b/i, "Swift", "main.swift", "swift main.swift"],
  [/\bsql\b|إس\s*كيو\s*إل/i, "SQL", "query.sql", "شغّله على أي قاعدة بيانات MySQL أو SQLite"],
  [/\bdart\b|دارت/i, "Dart", "main.dart", "dart run main.dart"],
  [/\bruby\b|روبي/i, "Ruby", "main.rb", "ruby main.rb"],
  [/\bc\b(?!\+)|لغة\s*سي\b/i, "C", "main.c", "gcc main.c -o app ثم ./app"],
];
const CODE_WORD = /(كود|برمجه|برمجة|داله|دالة|فانكشن|function|class|خوارزميه|خوارزمية|\bcode\b|\bprogram\b|\bscript\b|سكريبت\s*(?:بايثون|جافا|سي)|برنامج)/i;

function pickLang(raw) {
  for (const [re, name, file, run] of LANG_MAP) if (re.test(raw)) return { name, file, run };
  return null;
}

async function handleCode(env, msg, chatId, isOwner, lang) {
  if (!CAPTURE) { try { await sendText(env, chatId, "ثانية…"); } catch (e) {} }

  // lang: {name, file, run} — أي لغة يسميها المستخدم، مش قايمة ثابتة
  const raw = (msg.text || "").trim();
  const brief = raw.replace(/^\/?(?:code|كود)\s*/i, "").replace(/\s+/g, " ").trim() || raw;
  const wantsBinary = /(exe|executable|binary|ملف\s*تنفيذي|برنامج\s*جاهز|installer|setup|نسخه\s*تنفيذيه)/i.test(raw);
  const ask = `انت مبرمج محترف. اكتب ${lang.name} كامل وشغال للمطلوب ده: «${brief}».
قواعد:
- كود كامل يشتغل من أول مرة، من غير pseudo-code ومن غير "..." ناقصة.
- منظم: دوال واضحة، أسماء مفهومة، وتعليقات قصيرة بالعربي.
- معالجة الأخطاء والحالات الطرفية.
- من غير أي إيموجي.
- رجّع الكود بس من غير أي شرح قبله أو بعده ومن غير علامات كود.`;
  let out = "";
  const style = "\n\nالمهمة الحالية: كود بس، من غير أي شرح.";
  const parts = [{ type: "text", text: ask }];
  const models = [...new Set([env.GEMINI_MODEL, env.GEMINI_MODEL_STRONG, "gemini-3.1-flash-lite"].filter(Boolean))];
  for (const m of models) {
    try {
      const r = await geminiCall(env, parts, "", null, 6000, isOwner, m, 45000, "", style);
      out = String((r && r.text) || "");
      if (out.length > 250) break;
    } catch (e) { if (CAPTURE) CAPTURE.push(`[كود ${m}: ${String(e).slice(0, 60)}]`); }
  }
  let code = out.replace(/```[a-zA-Z+#]*\n?/g, "").replace(/```/g, "");
  code = code.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "").trim();
  if (code.length < 120) {
    await sendText(env, chatId, "مش عارف أكتب الكود دلوقتي، جرّب تقولي المطلوب بشكل أوضح.");
    return true;
  }
  const first = (brief || "برنامج").slice(0, 60);
  let line = `ده كود ${lang.name} لـ «${first}».\n\nتشغيله: ${lang.run}\n\nاللغات المشهورة بتطلع أنضف، ولو اللغة نادرة ممكن تحتاج تعديل صغير.`;
  if (wantsBinary) line += "\n\nملحوظة: أنا بكتب الكود بس — مش بجمّعه ولا ببني ملف تنفيذي.";
  await sendText(env, chatId, line);
  await sendBytes(env, chatId, new TextEncoder().encode(code + "\n"), lang.file, `كود ${lang.name} كامل`, "text/plain");
  return true;
}

async function handleNative(env, msg, chatId, isOwner) {
  if (!CAPTURE) { try { await sendText(env, chatId, "ثانية…"); } catch (e) {} }

  const raw = (msg.text || "").trim();
  const brief = raw.replace(/^\/?(?:apk|android|app)\s*/i, "").replace(/\s+/g, " ").trim() || raw;
  const useJava = /جافا|\bjava\b/i.test(raw) && !/كوتلن|kotlin/i.test(raw);
  const ask = `انت مطور أندرويد شاطر. اعمل مشروع أندرويد كامل عن: «${brief}».
اللغة: ${useJava ? "Java" : "Kotlin"} · Gradle Kotlin DSL · AGP 8.5.2 · Kotlin 1.9.24 (لو كوتلن) · compileSdk 34 · minSdk 24 · من غير أي مكتبات خارجية غير androidx.core:core-ktx.
مطلوب الملفات دي بالظبط:
settings.gradle.kts · build.gradle.kts · gradle.properties · app/build.gradle.kts · app/src/main/AndroidManifest.xml · app/src/main/java/com/example/app/MainActivity.${useJava ? "java" : "kt"} · app/src/main/res/values/strings.xml · app/src/main/res/values/themes.xml · .github/workflows/build.yml
الواجهة كلها بالعربي، من غير أي إيموجي. الكود يشتغل فعلاً: شاشة كاملة بوظيفة حقيقية، ومفيش أخطاء compile.
ملف build.yml يبني APK على GitHub Actions ويطلعه artifact.
رجّع الملفات بالشكل ده بالظبط: كل ملف يبدأ بسطر ===FILE: المسار=== وبعده محتواه، من غير أي كلام قبله أو بعده.`;
  let out = "";
  const style = "\n\nالمهمة الحالية: ملفات المشروع بس بالصيغة المطلوبة، من غير أي شرح.";
  const parts = [{ type: "text", text: ask }];
  const models = [...new Set([env.GEMINI_MODEL_STRONG, env.GEMINI_MODEL, "gemini-3.1-flash-lite"].filter(Boolean))];
  for (const m of models) {
    try {
      const r = await geminiCall(env, parts, "", null, 9000, isOwner, m, 50000, "", style);
      out = String((r && r.text) || "");
      if ((out.match(/===FILE:/g) || []).length >= 5) break;
    } catch (e) { if (CAPTURE) CAPTURE.push(`[أندرويد ${m}: ${String(e).slice(0, 60)}]`); }
  }
  const files = [];
  const re = /===\s*FILE:\s*(.+?)\s*===\s*\n([\s\S]*?)(?=\n===\s*FILE:|$)/g;
  let mm;
  while ((mm = re.exec(out))) {
    const path = mm[1].replace(/[`"']/g, "").trim().replace(/^\.?\//, "");
    let body = mm[2].replace(/\n+$/, "");
    body = body.replace(/```[a-zA-Z]*\n?/g, "").replace(/```/g, "");
    if (path && body.trim()) files.push([path, body + "\n"]);
  }
  if (files.length < 4) {
    await sendText(env, chatId, "مش عارف أطلع المشروع دلوقتي، جرّب تاني بعد شوية.");
    return true;
  }
  const zip = zipStore(files);
  const safe = brief.slice(0, 40).replace(/[^\w\u0621-\u064A -]/g, "").trim() || "android";
  await sendText(env, chatId, `مشروع أندرويد كامل (${useJava ? "Java" : "Kotlin"}) — ${files.length} ملف. ارفعه على GitHub وشغّل الـworkflow، وGitHub Actions يبني الـAPK مجانًا. أنا مش بجمّع الـAPK بنفسي.`);
  await sendBytes(env, chatId, zip, `${safe}.zip`, "مشروع أندرويد كامل — ارفعه على GitHub");
  return true;
}

async function handleSite(env, msg, chatId, isOwner) {
  if (!CAPTURE) { try { await sendText(env, chatId, "ثانية…"); } catch (e) {} }

  const raw = (msg.text || "").trim();
  const brief = raw.replace(/^\/?(?:site|web|app|موقع|تطبيق)\s*/i, "").replace(/\s+/g, " ").trim();
  const isBot = /(^|\s)(بوت|bot)(\s|$)/i.test(raw) && /(بوت|bot)/i.test(raw);
  const isGame = /(لعبة|لعبه|لعبة|\bgame\b)/i.test(raw);
  const isPlatform = /(منصة|منصه|\bplatform\b|متجر|سوق|ماركت)/i.test(raw);
  const isApp = /(تطبيق|ابليكيشن|أبليكيشن|برنامج|\bapp\b|\bapplication\b)/i.test(raw);
  const kind = isBot ? "bot" : isGame ? "game" : isPlatform ? "platform" : isApp ? "app" : "site";

  const base = `انت مطور شاطر. المطلوب: «${brief}».
قواعد إلزامية:
- ملف واحد فيه كل حاجة، من غير أي مكتبة خارجية ولا CDN ولا صور خارجية (SVG مضمّن أو تدرجات CSS بس).
- عربي RTL، موبايل-فرست، وشكل نضيف.
- ممنوع أي إيموجي خالص — استخدم كلام عربي عادي أو أيقونات SVG.
- كود شغال فعلاً مش شكل بس.`;

  const perKind = {
    game: `اعمل لعبة HTML5 كاملة تشتغل على الموبايل بالمص واللمس: كنترول باللمس (أزرار كبيرة أو سحب)، نتيجة، أعلى نتيجة محفوظة، وإعادة اللعب. متستخدمش أي ملف صوت أو صورة خارجي.`,
    platform: `اعمل منصة بسيطة: أصناف/أقسام، عناصر جواها، بحث وفلتر، وإضافة عنصر جديد — كل البيانات محفوظة في localStorage وبتفضل بعد ما يقفل الصفحة.`,
    app: `اعمل تطبيق ويب كامل: هيدر، تنقل (tabs أو أزرار)، شاشات بتتبدل، وحفظ في localStorage، ووظيفة حقيقية بتشتغل (إضافة/تعديل/حذف، أو حساب، أو قائمة).`,
    site: `اعمل صفحة تعريفية كاملة: هيدر، أقسام، ومحتوى عربي حقيقي مكتوب (مش Lorem)، وزرار بيعمل حاجة.`,
    bot: `اعمل كود بوت تليجرام كامل بلغة بايثون، من غير أي مكتبة غير requests، شغال فعلاً: يقرا التحديثات polling، فيه توكن في متغير BOT_TOKEN، و٣ أوامر عربية مفيدة، وتعليقات بالعربي. رجّع الكود بس من غير أي شرح.`,
  };

  let outText = "";
  const style = "\n\nالمهمة الحالية: الكود بس، من غير أي شرح.";
  const parts = [{ type: "text", text: base + "\n" + perKind[kind] + (kind === "bot" ? "" : "\n\nرد بكود HTML بس من <!DOCTYPE html> لـ </html>.") }];
  // نجرب السريع الأول؛ لو الناتج رفيع نجرّب الموديلات التقيلة ونحتفظ بأحسن نتيجة
  const models = [...new Set([env.GEMINI_MODEL, env.GEMINI_MODEL_STRONG, env.GEMINI_MODEL_FALLBACK, "gemini-3.1-flash-lite"].filter(Boolean))];
  let best = "";
  for (const m of models) {
    try {
      const r = await geminiCall(env, parts, "", null, 8000, isOwner, m, 18000, "", style);
      const cand = String((r && r.text) || "");
      const ok = kind === "bot" ? cand.length > 400 : /<body/i.test(cand);
      if (ok && cand.length > best.length) best = cand;
      const enough = kind === "bot" ? best.length > 1200 : best.length > 6000;
      if (enough) break;
    } catch (e) { if (CAPTURE) CAPTURE.push(`[بناء ${m}: ${String(e).slice(0, 60)}]`); }
  }
  outText = best;
  const thin = kind === "bot" ? outText.length < 1200 : !(/<body/i.test(outText) && outText.length > 6000);
  if (thin) {
    try {
      const g = await groqChat(env, parts, "", 6000, isOwner, env.GROQ_MODEL || "qwen/qwen3.8-27b", 45000, "", style);
      const cand = String((g && g.text) || "");
      if ((kind === "bot" ? cand.length > 400 : /<body/i.test(cand)) && cand.length > outText.length) outText = cand;
    } catch (e) { if (CAPTURE) CAPTURE.push(`[بناء groq: ${String(e).slice(0, 60)}]`); }
  }
  const stripEmoji = (x) => x.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}]/gu, "");

  if (kind === "bot") {
    let code = stripEmoji(outText).replace(/```[a-z]*/gi, "").trim();
    if (code.length < 400) {
      await sendText(env, chatId, "مش عارف أكتب كود البوت دلوقتي، جرّب تقولي المطلوب بشكل أوضح.");
      return true;
    }
    const id = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Date.now())).slice(0, 12);
    const esc = code.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const page = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>كود البوت</title><style>body{margin:0;background:#0b0b0d;color:#efece5;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;padding:16px}pre{white-space:pre-wrap;word-break:break-word;background:#12151b;border:1px solid rgba(201,164,76,.25);border-radius:14px;padding:14px;font-size:13px;line-height:1.7;direction:ltr;text-align:left}h1{font-size:17px;color:#e9c88a;margin:0 0 12px}</style></head><body><h1>كود البوت</h1><pre>${esc}</pre></body></html>`;
    try { await env.STATE.put(`site:${id}`, page, { expirationTtl: 60 * 60 * 24 * 30 }); } catch (e) {}
    await sendText(env, chatId, `كود البوت جاهز. شغّله ببايثون وحط التوكن مكان BOT_TOKEN.\nhttps://alnisr.alnisr.workers.dev/site/${id}/`);
    await sendDocument(env, chatId, code, "bot.py", "الكود كامل — شغّله ببايثون", "text/x-python");
    return true;
  }

  let html = outText;
  const a = html.search(/<!DOCTYPE html>|<html/i);
  const b = html.lastIndexOf("</html>");
  if (a >= 0 && b > a) html = html.slice(a, b + 7);
  html = stripEmoji(html);
  if (!html || !/<body/i.test(html)) {
    await sendText(env, chatId, "مش عارف أطلع المطلوب دلوقتي، جرّب تقولي المطلوب بشكل أوضح.");
    return true;
  }
  const id = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Date.now())).slice(0, 12);
  const title = (html.match(/<title[^>]*>([^<]{1,60})<\/title>/i) || [])[1] || (kind === "game" ? "لعبتي" : kind === "app" ? "تطبيقي" : "الصفحة");
  const pwaTags = `<link rel="manifest" href="/site/${id}/manifest.webmanifest"><meta name="theme-color" content="#0b0b0d"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><script>if("serviceWorker" in navigator){navigator.serviceWorker.register("/site/${id}/sw.js",{scope:"/site/${id}/"}).catch(function(){})}</script>`;
  if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, pwaTags + "</head>");
  else html = pwaTags + html;
  try { await env.STATE.put(`site:${id}`, html, { expirationTtl: 60 * 60 * 24 * 30 }); } catch (e) { if (CAPTURE) CAPTURE.push(`[حفظ فشل ${String(e).slice(0, 50)}]`); }
  const url = `https://alnisr.alnisr.workers.dev/site/${id}/`;
  const label = kind === "game" ? "اللعبة" : kind === "platform" ? "المنصة" : kind === "app" ? "التطبيق" : "الصفحة";
  const tail = kind === "site"
    ? "متاحة ٣٠ يوم."
    : "بتتثبت على الشاشة وتشتغل زي تطبيق. عايز APK؟ حط اللينك في PWABuilder (مجاني).";
  await sendText(env, chatId, `${label}: «${String(title).trim()}»\n${url}\n${tail}`);
  await sendDocument(env, chatId, html, "index.html", `${label} — الملف كامل`);
  return true;
}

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
    media.push([pick.file_id, "photo", pick.mime_type || "image/jpeg"]);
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
        parts.push({ type: "image", data: b64(buf), mime_type: srcMime || guessMime(path, "image/jpeg") });
        note += " [صورة]";
      } else if (kind === "video" || kind === "document") {
        const mime = srcMime || guessMime(path, "application/octet-stream");
        const pType = kind === "video" ? "video"
          : mime.startsWith("image/") ? "image"
          : mime.startsWith("audio/") ? "audio" : "document";
        parts.push({ type: pType, data: b64(buf), mime_type: mime });
        note += kind === "video" ? " [فيديو]" : " [ملف]";
      } else {
        parts.push({ type: "audio", data: b64(buf), mime_type: srcMime || guessMime(path, "audio/ogg") });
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

// كلمات مفتاحية بتتحول لأوامر — بشرط إن الرسالة تكون الكلمة لوحدها
const CMD_WORDS = [
  ["/subscribe", ["اشتراك", "الاشتراك", "باقات", "باقه", "باقتي", "sub", "subscribe", "subscription"]],
  ["/mystatus", ["حالتي", "مستواي", "حاله", "status", "حدودي", "حدي", "الحدود", "حدود", "حسابي"]],
  ["/model", ["موديل", "الموديل", "model"]],
  ["/help", ["مساعده", "help", "اوامر", "commands", "الاوامر"]],
  ["/voice", ["وضع", "الصوت", "اعدادات", "voice", "settings", "mode"]],
];

// مسافة تحرير واحدة بس
function closeTo(word, target) {
  if (word === target) return true;
  if (Math.abs(word.length - target.length) > 1) return false;
  const a = word, b = target;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// نوحّد الهمزات والتشكيل عشان «إشتراك» و«اشتراك» و«الإشتراك» يبقوا نفس الكلمة
function normalizeAr(x) {
  return String(x || "")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();
}

function mapBareCommand(t) {
  const raw = String(t || "").trim().replace(/[\s؟!.،,؛:]+$/g, "");
  const s = normalizeAr(raw);
  if (!s) return t;
  // مسح المحادثة
  if (/(امسح|مسح|انسى|نسي|نسيان)/.test(s) && /(المحادثه|المحادثة|الكلام|الشات|كل حاجه|كل حاجة|الذاكره|الذاكرة)/.test(s)) return "/reset";
  if (/(ابدأ|ابدا|نبدأ|نبدا)/.test(s) && /(من جديد|من الاول|من الأول|جديده|جديدة)/.test(s)) return "/reset";
  // «خليك بتتكلم صوت» / «رد بصوت» → إعدادات الصوت
  if (/(صوت|فويس|voice)/.test(s) && /(تكلم|بتتكلم|اتكلم|خليك|رد|ترد|كلمني)/.test(s)) return "/voice";
  // «عايز ألغي الاشتراك» → حالة الاشتراك
  if (/(الغاء|الغي|الغى|اوقف|ايقاف)/.test(s) && /(اشتراك)/.test(s)) return "/mystatus";
  // «عايز أشترك» / «محتاج باقة» → الباقات على طول
  if (/(عايز|عاوز|نفسي|حابب|محتاج|هشترك|اشترك لي|اشتركلي)/.test(s) && /(اشترك|اشتراك|باقه|باقة|الباقات)/.test(s)) return "/subscribe";
  // «اشترك إزاي؟» / «إزاي أشترك» → نفس رسالة الباقات على طول
  if (/(اشتراك|اشترك)/.test(s) && /(ازاي|إزاي|كيف|طريقه|طريقة|خطوات)/.test(s)) return "/subscribe";
  // أسئلة عن تفاصيل الباقات نفسها (مش حالة المستخدم) → شرح الباقات
  if (/(باقه|باقة|الباقات|المدفوع|الاشتراك|اشتراك)/.test(s) && /(كام|فيه ايه|فيه إيه|بيشمل|بتشمل|بتوفر|رسايل|رسائل|فويس|صوت|مميزات|ميزه|ميزة|بكام|سعر|السعر|اجيبه|اجيب)/.test(s) && !/(انا|أنا|فاضل لي|فاضلي|حالتي|اشتراكي|خلص)/.test(s)) return "/subscribe";
  // أسئلة حالة الاشتراك: «اشتراكي خلص امتى؟»
  if (/(اشتراكي|الاشتراك بتاعي)/.test(s) && /(خلص|باقي|فاضل|امتي|متي|لحد|لغايه|بينتهي)/.test(s)) return "/mystatus";
  const words = s.split(" ");
  if (words.length > 2) return t;
  for (const [cmd, keys] of CMD_WORDS) {
    if (words.every((w) => keys.some((k) => closeTo(w, k)))) return cmd;
  }
  return t;
}

const INTENT_PROMPT = `صنّف رسالة المستخدم لنية واحدة. رجّع JSON فقط بالشكل: {"intent":"...","confidence":0.0}
النوايا المسموحة:
- subscribe: عايز يشترك، أو بيسأل عن الباقات/الأسعار/طريقة الدفع/إزاي يشترك.
- status: بيسأل عن اشتراكه هو أو حالته أو حدوده أو فاضل له كام أو امتى يخلص.
- voice: عايز يغيّر الصوت، أو يخلي البوت يرد بصوت، أو يقفل الصوت.
- model: عايز يغيّر الموديل أو يختار موديل.
- help: عايز مساعدة أو يسأل البوت بيعمل إيه أو الأوامر المتاحة.
- chat: أي كلام أو سؤال عادي (ده الافتراضي لو مش متأكد).
confidence رقم من 0 لـ1. لو الرسالة سؤال معرفي عادي (دين، تاريخ، حساب، نصيحة) خليها chat بثقة عالية.`;

async function detectIntent(env, text) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.INTENT_TIMEOUT_MS || 5000));
  try {
    const res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
        input: [{ type: "user_input", content: [{ type: "text", text: String(text).slice(0, 300) }] }],
        system_instruction: INTENT_PROMPT,
        generation_config: { max_output_tokens: 80 },
      }),
      signal: ctl.signal,
    });
    if (!res.ok) return { intent: "chat", confidence: 0 };
    const data = await res.json();
    let out = "";
    for (const step of data.steps || []) {
      if (step.type !== "model_output") continue;
      for (const c of step.content || []) if (c.type === "text" && c.text) out += c.text;
    }
    const m = out.match(/\{[\s\S]*\}/);
    if (!m) return { intent: "chat", confidence: 0 };
    const j = JSON.parse(m[0]);
    return { intent: String(j.intent || "chat"), confidence: Number(j.confidence || 0) };
  } catch { return { intent: "chat", confidence: 0 }; }
  finally { clearTimeout(timer); }
}

function normGreet(s) {
  return String(s || "").replace(/[\u064B-\u0652]/g, "").replace(/[أإآٱ]/g, "ا").replace(/[ىي]/g, "ي").replace(/[ةه]/g, "ه").replace(/[^\u0621-\u064A ]/g, " ").replace(/\s+/g, " ").trim();
}
const GREET_SET = new Set([
  "عامل اي","عامل ايه","عامل إيه","عامل اية","عامله ايه","عاملين","اخبارك","اخبارك ايه","اخبارك إيه","ازيك","إزيك","ازاي حالك","إزاي حالك","كيفك","كيف حالك","كيف الحال",
  "ايه الاخبار","إيه الأخبار","فيه ايه","فيه إيه","مالك","صباح الخير","صباح النور","مساء الخير","مساء النور","تصبح علي خير","تصبح على خير","صباح الفل","مساء الفل",
  "سلام عليكم","السلام عليكم","اهلا","اهلاً","أهلاً","مرحبا","مرحباً","هاي","هلا","هالو","سلام","اهلا وسهلا","نورت","ازيك يا","اخبارك يا"
].map(normGreet));
function isGreeting(text) {
  const n = normGreet(text);
  if (!n || n.length > 40) return false;
  if (GREET_SET.has(n)) return true;
  const noYa = n.replace(/^يا\s+\S+\s+/, "").replace(/\s+يا\s+\S+$/, "").trim();
  if (noYa && GREET_SET.has(noYa)) return true;
  if (/^(ايه|إيه) يا (عم|باشا|صحبي|صاحبي|نجم|زعيم)$/.test(n)) return true;
  if (/^(عامل|اخبارك|ازيك|كيفك)\s+(ايه|إيه|اي|اية)\s+يا\s+\S+$/.test(n)) return true;
  return false;
}

const SEEN_MEM = new Map();   // حماية من إعادة إرسال نفس التحديث من تليجرام
const META_HINT = /(اشتراك|اشترك|باقات|باقه|حالتي|حسابي|حدود|فاضل|صوت|فويس|voice|موديل|مساعد|help|ساعدني|غيّر|غير|بدّل|بدل)/;

const HELP = "أنا النسر العظيم، مساعدك الشخصي هنا.\nابعتلي أي حاجة: كلام، صورة، فويس، ملف، أو لينك وأنا أرد عليك.\n\nعايز تشترك أو تعرف باقاتك؟ اسألني عادي.\nعايز تغيّر الصوت أو الموديل أو تعرف حدودك؟ قولي وأنا أظبطها.\nعايز نبدأ كلام من الأول؟ قول «ابدأ من جديد».";

async function handleMessage(env, msg) {
  try {
    return await handleMessageInner(env, msg);
  } catch (e) {
    const chatId = String(msg?.chat?.id || "");
    if (CAPTURE) CAPTURE.push(`[خطأ: ${String(e && e.message || e).slice(0, 300)}]`);
    const pid = PLACE.get(String(chatId));
    PLACE.delete(String(chatId));
    const sorry = "حصلت مشكلة عندي وأنا برد على الرسالة دي. ابعتها تاني وأنا هظبطها.";
    let done = false;
    if (pid && pid !== -1 && !CAPTURE) {
      try {
        const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: pid, text: sorry });
        done = !!(r && r.ok !== false);
      } catch (e2) {}
    }
    if (!done) { try { await sendText(env, chatId, sorry); } catch (e3) {} }
    console.error("handleMessage failed:", String(e && e.stack || e).slice(0, 500));
  }
}

async function handleMessageInner(env, msg) {
  const chatId = String(msg?.chat?.id || "");
  if (!chatId) return;
  let text = mapBareCommand((msg.text || "").trim());
  // طبقة فهم النية: بتشتغل للرسايل القصيرة أو اللي فيها إشارة لأمر
  const rawText = (msg.text || "").trim();
  // تحية: رد محلي فوري قبل أي فحص نية أو قراءة تخزين
  if (rawText && isGreeting(rawText)) {
    const isOwner = String(chatId) === String((env.OWNER_CHAT_ID || "").trim());
    const pool = isOwner
      ? ["أهلاً يا إبراهيم، أخبارك إيه؟", "أهلاً يا إبراهيم 👋 عامل إيه النهاردة؟", "أهلًا بيك يا إبراهيم، إيه الأخبار؟"]
      : ["أهلاً بيك، أخبارك إيه؟", "أهلاً 👋 إيه الأخبار؟", "أهلًا بيك، عامل إيه؟"];
    await sendText(env, chatId, pool[Math.floor(Math.random() * pool.length)]);
    return;
  }
  // حذف رسالة بالرد عليها: يرد على الرسالة ويكتب «امسح»
  if (msg.reply_to_message && String(chatId) === String((env.OWNER_CHAT_ID || "").trim()) && /^\s*(امسح|امسحي|احذف|شيل)\s*[!.،]*\s*$/i.test(String(rawText || ""))) {
    try {
      await tg(env, "deleteMessage", { chat_id: chatId, message_id: msg.reply_to_message.message_id });
      await tg(env, "deleteMessage", { chat_id: chatId, message_id: msg.message_id });
    } catch (e) {}
    return;
  }

  // رسالة قصيرة مبهمة («ممكن» «تمام» «؟» «ليه»): سؤال توضيحي قصير بدل ما البوت يفتح مسار من دماغه
  if (rawText && !msg.voice && !msg.audio && !msg.photo && !msg.document && !msg.video && !rawText.startsWith("/")) {
    const normV = normalizeAr(rawText).replace(/[؟?.,،!:؛]/g, " ").trim();
    const wV = normV.split(/\s+/).filter(Boolean);
    const VAGUE = /^(ممكن|تمام|طيب|ماشي|خلاص|أوكي|اوكي|أوك|ok|okay|يعني|إيه|ايه|ليه|ازاي|إزاي|أه|اه|لا|لأ|امم|مم|؟)$/;
    const onlyMarks = !/[A-Za-z0-9\u0621-\u064A]/.test(rawText);   // حروف أو أرقام بس؛ علامات الترقيم وحدها مش سؤال
    if (onlyMarks || (wV.length > 0 && wV.length <= 3 && wV.every((x) => VAGUE.test(x)))) {
      let pending = null;
      try { const dV = await docGet(env, chatId); pending = (dV && (dV.awaiting || dV.pending)) || null; } catch (e) {}
      if (!pending) { try { pending = await sget(env, `awaiting:${chatId}`); } catch (e) {} }
      if (!pending) {
        const nm = String(chatId) === String((env.OWNER_CHAT_ID || "").trim()) ? " يا إبراهيم" : "";
        const line = onlyMarks ? `قصدك إيه${nm}؟` : `ممكن توضح${nm} أكتر؟ إيه اللي في دماغك؟`;
        await sendText(env, chatId, line);
        return;
      }
    }
  }
  const bareVoiceRequest = /^\s*(فويس|صوت|رد صوتي|رد بالصوت|عايز فويس|ابعت فويس|قول بصوتك)\s*[؟!.،]*\s*$/i.test(rawText);
  if (!text.startsWith("/") && rawText && !bareVoiceRequest && !msg.voice && !msg.audio && !msg.document && !msg.video && !msg.photo) {
    const words = normalizeAr(rawText).split(" ").filter(Boolean);
    if (META_HINT.test(normalizeAr(rawText)) && words.length <= 8) {
      const det = await detectIntent(env, rawText);
      const map = { subscribe: "/subscribe", status: "/mystatus", voice: "/voice", model: "/model", help: "/help" };
      if (det.intent !== "chat" && det.confidence >= 0.6 && map[det.intent]) text = map[det.intent];
      if (CAPTURE) CAPTURE.push(`[نية: ${det.intent} (ثقة ${det.confidence})]`);
    }
  }
  if (text !== rawText) msg = { ...msg, text };
  const kv = env.STATE;
  const t0 = Date.now();
  tg(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});   // fire-and-forget: 150ms saved
  let placeholderId = null;
  const quickText = (msg.text || "").trim();

  // الميزات اللي مش محتاجة موديل بتتنفذ بسرعة (من غير عدّاد ولا قراءات)
  // لو الطلب بيسمّي حاجة تتبني (لعبة/تطبيق/موقع/منصة/بوت/مسلسل/فيلم/كود) يروح لمسار البناء، مش لميزة تانية
  const buildIntentEarly = (() => {
    const t0x = String((msg.text || "")).trim();
    if (!t0x) return false;
    const names = /(لعبة|لعبه|تطبيق|ابليكيشن|أبليكيشن|موقع|منصه|منصة|بوت|مسلسل|فيلم|كود|برنامج|\bgame\b|\bapp\b|\bsite\b|\bplatform\b|\bbot\b|\bapk\b)/i.test(t0x);
    const ask = /(اعمل|اعملي|عامللي|عايز|عاوز|محتاج|اكتب|صمم|انشئ|أنشئ|سوّي|سوي|\bbuild\b|\bcreate\b|\bmake\b|\bdesign\b)/i.test(t0x);
    return names && ask;
  })();
  if (quickText && !quickText.startsWith("/") && !buildIntentEarly) {
    try {
      if (await features.handleFeature(env, { chatId, text, kv: env.STATE, send: (m) => sendText(env, chatId, m) })) return;
    } catch (e) { if (CAPTURE) CAPTURE.push(`[features error: ${String(e).slice(0, 160)}]`); }
  }

  // طلب صورة: البوت يولّدها بنفسه ويبعتها (Workers AI / flux-1-schnell)
  let imgIntent = false, awaitingSubject = false, imgDoc = null, usedModel = "";
  if (quickText && !quickText.startsWith("/") && !msg.photo && !msg.document && !msg.voice) {
    if (IMG_REQ.test(quickText) || IMG_WORD.test(quickText) || /(^|\s)(صورة|صوره|رسمة|رسمه)(\s|$)/.test(quickText)) imgIntent = true;
    if (!imgIntent) {
      try {
        const d0 = await docGet(env, chatId);
        const at = d0 && Number(d0.imgask || 0);
        awaitingSubject = !!at && Date.now() - at < 15 * 60 * 1000;
        if (awaitingSubject && quickText.split(/\s+/).filter(Boolean).length <= 7) imgIntent = true;
      } catch (e) {}
    }
  }
  if (imgIntent) {
    const subject = quickText
      .replace(IMG_REQ, " ")
      .replace(/\b(صورة|صوره|صور|رسمة|رسمه|لوجو|شعار|بوستر|خلفية|لي|لى|من فضلك|لو سمحت|عايز|عاوز|ممكن)\b/g, " ")
      .replace(/[؟!.,،]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    let finalSubject = subject;
    if (finalSubject.length < 2 && /(لوجو|شعار|logo)/i.test(quickText)) finalSubject = "لوجو النسر العظيم، نسر ذهبي فخم على خلفية داكنة";
    if (finalSubject.length < 2) {
      try { await docPatch(env, chatId, { imgask: Date.now() }); } catch (e) {}
      await sendText(env, chatId, "عايز صورة إيه؟");
      return;
    }
    try { await docPatch(env, chatId, { imgask: 0 }); } catch (e) {}
    const t0img = Date.now();
    let promptEn = "";
    try {
      const pr = await geminiCall(env, [{ type: "text", text:
        `Translate the request into ONE short English image prompt (max 25 words). English letters ONLY — Arabic letters are not allowed. Return the prompt alone, no quotes, no explanation.\nRequest: ${finalSubject}` }],
        "", null, 120, String(chatId) === String(env.OWNER_CHAT_ID || ""), env.GEMINI_MODEL || "gemini-3.1-flash-lite", 8000);
      promptEn = String(pr.text || "").replace(/^["'\s]+|["'\s]+$/g, "").replace(/\n+/g, " ").slice(0, 400);
      if (/[\u0600-\u06FF]/.test(promptEn)) promptEn = arToEnPrompt(finalSubject) || "concept art";
    } catch (e) { promptEn = ""; }
    if (!promptEn || /[\u0600-\u06FF]/.test(promptEn)) promptEn = arToEnPrompt(finalSubject) || promptEn || finalSubject;
    promptEn = promptEn + ", highly detailed, cinematic lighting, 4k";
    try {
      const b64 = await genImage(env, promptEn, 4);
      const isOwn = String(chatId) === String(env.OWNER_CHAT_ID || "");
      const cap = `صورتك يا ${isOwn ? "إبراهيم" : "صاحبي"} 🦅\n«${finalSubject.slice(0, 80)}»`;
      const okPhoto = await sendPhoto(env, chatId, b64, cap);
      if (!okPhoto) await sendText(env, chatId, "الصورة اتولدت بس مش راضية تتبعت، جرّب تاني.");
      if (CAPTURE) CAPTURE.push(`[صورة في ${Date.now() - t0img}ms · ${promptEn.slice(0, 80)}]`);
      return;
    } catch (e) {
      await sendText(env, chatId, "توليد الصور مش راضي يشتغل دلوقتي. جرّب تاني بعد شوية.");
      if (CAPTURE) CAPTURE.push(`[خطأ صورة: ${String(e).slice(0, 140)}]`);
      return;
    }
  }

  // رسالة مؤقتة واحدة بتتبدل بالرد — بتتعمل بعد ما الميزات المحلية تاخد فرصتها
  if (quickText && !quickText.startsWith("/") && !msg.photo && !msg.voice && !msg.document && !msg.video) {
    placeholderId = await sendPlaceholder(env, chatId, "ثانية…");
    if (CAPTURE) CAPTURE.push(`[أول حاجة ظهرت بعد ${Date.now() - t0}ms]`);
  }

  // القفل: صاحب البوت بس (OWNER_CHAT_ID هو الحكم لو موجود)
  let owner = (env.OWNER_CHAT_ID || "").trim() || (await kv.get("owner"));
  if (!owner) {
    owner = chatId;
    try { await kv.put("owner", owner); } catch (e) {}
  }


  // نبدأ قراءات التخزين بالتوازي مع فحص الاشتراك (مش بعد بعض)
  const memKeyEarly = chatId === owner ? "memory" : `memory:${chatId}`;
  const docP = docGet(env, chatId);
  const subP = billing.sub(env, chatId);
  const flushP = features.flushForChat(env, chatId).catch(() => 0);
  const kvStateP = kvGetCached(env, `chat:${chatId}`, 900);
  const kvMemP = kvGetCached(env, memKeyEarly, 600);
  const kvProfP = loadProfile(env, chatId, msg.from);
  const readsP = Promise.all([kvStateP, kvMemP, kvProfP, subP, flushP]);
  readsP.catch(() => {});
  const quotaP = billing.consume(env, chatId, "text");
  quotaP.catch(() => {});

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
    const nowMs = Date.now();
    for (const [k, ts] of SEEN_MEM) { if (nowMs - ts > 10 * 60 * 1000) SEEN_MEM.delete(k); }
    if (SEEN_MEM.has(key)) return;                       // نفس التحديث اتعالج في نفس الـisolate
    SEEN_MEM.set(key, nowMs);
    try { if (await kv.get(key)) return; } catch (e) {}   // KV للاحتياط (ممكن يتأخر)
    try { await kv.put(key, "1", { expirationTtl: 86400 }); } catch (e) {}
  }

  const forgetRe = /^\s*(\/reset|\/new|\/forget|انسى|انسي|انساني|امسح\s*(لي\s*)?(ذاكرتي|الذاكرة|المحادثة|كل\s*حاجة)|forget(\s+me)?)\s*[؟!.،]*\s*$/i;
  if (text.startsWith("/reset") || text.startsWith("/new") || forgetRe.test(text) || forgetRe.test(normalizeAr(text))) {
    await kvDelCached(env, `chat:${chatId}`);
    const memKey2 = chatId === owner ? "memory" : `memory:${chatId}`;
    await kvDelCached(env, memKey2);
    await kvDelCached(env, profileKey(chatId));
    await docPatch(env, chatId, { iid: null, turns: [], summary: "", facts: [], profile: {} });
    await sendText(env, chatId, "مسحت المحادثة والذاكرة كلها. الاشتراك زي ما هو — مش متأثر. نبدأ من جديد، اسألني أي حاجة.");
    return;
  }

  if (text.startsWith("/model") || /^\s*(موديل|الموديل|غير الموديل|change model)\s*$/i.test(text)) {
    const cur = (await kv.get(`model:${chatId}`)) || "auto";
    const rows = [];
    for (const opt of MODEL_OPTIONS(env)) {
      const mark = cur === opt.key ? "✅ " : "";
      rows.push([{ text: `${mark}${opt.label}`, callback_data: `model:${opt.key}` }]);
    }
    rows.push([{ text: `${cur === "auto" ? "✅ " : ""}تلقائي`, callback_data: "model:auto" }]);
    const kb = { inline_keyboard: rows };
    const curLabel = cur === "auto" ? "تلقائي (حسب السؤال)" : (MODEL_OPTIONS(env).find((o) => o.key === cur)?.label || cur);
    const body = `الموديل الحالي: ${curLabel}\nاختار اللي تحبه:`;
    if (CAPTURE) {
      CAPTURE.push(body);
      CAPTURE.push(`[أزرار: ${rows.flat().map((b) => `${b.text} → ${b.callback_data}`).join(" | ")}]`);
    } else {
      await tg(env, "sendMessage", { chat_id: chatId, text: body, reply_markup: kb });
    }
    return;
  }

  if (text.startsWith("/start")) {
    await sendText(env, chatId, chatId === owner ? "أهلاً يا إبراهيم 👋 أخبارك إيه؟" : "أهلاً بيك 👋 أخبارك إيه؟");
    return;
  }
  if (text.startsWith("/help")) { await sendText(env, chatId, features.menuText()); return; }
  if (text.startsWith("/voice")) {
    const arg = (text.split(/\s+/)[1] || "").toLowerCase();
    const cur = (await kv.get(`voice:${chatId}`)) || env.VOICE_REPLY || "voice";
    let next = cur === "always" ? "voice" : cur === "voice" ? "off" : "always";
    if (["on", "always", "دايما", "دايماً"].includes(arg)) next = "always";
    if (["off", "close", "قفل"].includes(arg)) next = "off";
    if (["voice", "auto"].includes(arg)) next = "voice";
    try { await kv.put(`voice:${chatId}`, next); } catch (e) {}
    const label = next === "always" ? "هرد بفويس على كل رسالة"
      : next === "voice" ? "هرد بفويس لما تبعتلي فويس، ونص لما تكتب"
      : "الفويس مقفول، هرد نص بس";
    await sendText(env, chatId, `${label}\n(قولي «غيّر الصوت» لو عايز تغيّره)`);
    return;
  }

  if (CAPTURE) CAPTURE.push(`[t access=${Date.now() - t0}ms]`);
  const quota = await quotaP;
  if (!quota.ok) {
    await sendText(env, chatId, quota.reason === "crowded"
      ? "البوت مزحوم دلوقتي، جرّب بعد شوية."
      : quota.plan === "free"
      ? "خلصت رسايل النهاردة في النسخة المجانية. بكرة ترجع، أو اشترك في النسر+ وكمل على طول — قولي «عايز أشترك»."
      : "وصلت لحد رسايل النهاردة. جرّب تاني بكرة.");
    return;
  }

  // ترجمة: أمر صريح (/tr أو «ترجم»)، أو رسالة محوّلة بلغة مش عربية
  {
    const trRaw = (msg.text || msg.caption || "").trim();
    const trForward = !!(msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name || msg.forward_date);
    const trAsk = TR_HEAD.test(trRaw) || TR_BARE.test(trRaw) || TR_NAT.test(trRaw) || (trForward && trRaw.length > 2 && !looksArabic(trRaw));
    if (trAsk) {
      if (CAPTURE) CAPTURE.push("[مسار الترجمة]");
      await handleTranslate(env, msg, chatId, String(chatId) === String((env.OWNER_CHAT_ID || "").trim()));
      return;
    }
  }

  // مسلسلات وأفلام: خطة إنتاج + صور مشاهد
  {
    const srRaw = (msg.text || "").trim();
    if (srRaw && !msg.photo && !msg.voice && !msg.audio && !srRaw.startsWith("/")) {
      const own = String(chatId) === String((env.OWNER_CHAT_ID || "").trim());
      const imgM = srRaw.match(SERIES_IMGS_RE);
      if (imgM && /(حلقه|حلقة|مشهد|صور)/.test(srRaw) && !SERIES_Q.test(srRaw)) {
        if (CAPTURE) CAPTURE.push("[مسار صور الحلقات]");
        await handleSeriesImages(env, msg, chatId, imgM);
        return;
      }
      if (SERIES_WORD.test(srRaw) && !SERIES_Q.test(srRaw) && (SERIES_ASK.test(srRaw) || srRaw.split(/\s+/).filter(Boolean).length <= 6)) {
        if (CAPTURE) CAPTURE.push("[مسار مسلسل/فيلم]");
        await handleSeries(env, msg, chatId, own);
        return;
      }
      {
        const lg = pickLang(srRaw);
        const named = (srRaw.match(/بلغة\s+([A-Za-z\u0621-\u064A]{2,20})/) || [])[1] || "";
        const codeAsk = /(اكتب|اعمل|اعملي|عايز|عاوز|محتاج|ساعدني|write|make|create|build)/i.test(srRaw);
        const anyLang = lg || named || /(برمجه|برمجة|\bcode\b|\bprogram\b)/i.test(srRaw);
        if (anyLang && CODE_WORD.test(srRaw) && codeAsk && !SITE_Q.test(srRaw)) {
          const target = lg || { name: named || "اللغة المطلوبة", file: "main.txt", run: "شغّله بالطريقة المعتادة في اللغة دي" };
          if (CAPTURE) CAPTURE.push(`[مسار كود ${target.name}]`);
          await handleCode(env, msg, chatId, own, target);
          return;
        }
      }
      if (NATIVE_RE.test(srRaw) && !SITE_Q.test(srRaw) && /(اعمل|اعملي|عايز|عاوز|اكتب|صمم|انشئ|أنشئ|سوّي|سوي|build|create|make|design|code)/i.test(srRaw)) {
        if (CAPTURE) CAPTURE.push("[مسار مشروع أندرويد]");
        await handleNative(env, msg, chatId, own);
        return;
      }
      if (SITE_WORD.test(srRaw) && !SITE_Q.test(srRaw) && SITE_ASK.test(srRaw)) {
        if (CAPTURE) CAPTURE.push("[مسار صفحة ويب]");
        await handleSite(env, msg, chatId, own);
        return;
      }
    }
  }

  const memKey = chatId === owner ? "memory" : `memory:${chatId}`;
  let stateRaw, memoryRaw, profile, subRec;
  const doc = await docP;
  if (doc && Array.isArray(doc.turns)) {
    // المسار السريع: كل حالة المستخدم من الـDO
    stateRaw = { iid: doc.iid || null, turns: doc.turns, summary: doc.summary || "" };
    memoryRaw = doc.facts || [];
    profile = { name: "", username: "", facts: [], prefs: [], topics: [], ...(doc.profile || {}) };
    subRec = await subP;
    if (CAPTURE) CAPTURE.push("[من الـDO]");
  } else {
    [stateRaw, memoryRaw, profile, subRec] = await readsP;
    await docPatch(env, chatId, {
      iid: stateRaw?.iid || null,
      turns: stateRaw?.turns || [],
      summary: stateRaw?.summary || "",
      facts: memoryRaw || [],
      profile: { name: profile?.name || "", username: profile?.username || "", facts: profile?.facts || [], prefs: profile?.prefs || [], topics: profile?.topics || [] },
    });
  }
  if (CAPTURE) CAPTURE.push(`[t reads=${Date.now() - t0}ms]`);
  const state = stateRaw || { iid: null, turns: [], summary: "" };
  const memory = memoryRaw || [];
  const voiceMode = (await kv.get(`voice:${chatId}`)) || env.VOICE_REPLY || "voice";
  const bareVoiceAsk = /^\s*(فويس|صوت|voice|رد صوتي|رد بالصوت|عايز فويس|ابعت فويس|قول بصوتك)\s*[؟!.،]*\s*$/i.test(text);
  const voiceAsk = asksForVoice(text);
  if (bareVoiceAsk) {
    const vq = await billing.consume(env, chatId, "voice");
    if (vq.ok) {
      const line = chatId === owner
        ? "أنا معاك يا إبراهيم، قول اللي عندك وأنا هرد عليك بصوت."
        : "أنا معاك، قول اللي عندك وأنا هرد عليك بصوت.";
      try {
        const a = await synthesize(env, line);
        await sendText(env, chatId, line);
        await sendVoice(env, chatId, a.b64, a.mime, a.name);
      } catch (e) {
        // طلب صوت صريح: نقوله مرة واحدة بهدوء إن الصوت مش متاح دلوقتي
        await sendText(env, chatId, e.allQuota
          ? "الصوت مش متاح دلوقتي (حصة جوجل اليومية خلصت). الصوت بيرجع بكرة الساعة ١٠ الصبح. هرد عليك كتابة."
          : "الصوت مش راضي يطلع دلوقتي، هرد كتابة.");
      }
    } else {
      await sendText(env, chatId, vq.reason === "global"
        ? "الفويس مش متاح دلوقتي (الحصة اليومية خلصت)، هرد عليك كتابة. بكرة يرجع عادي."
        : "حصة الفويس بتاعتك خلصت النهاردة، هرد عليك كتابة. بكرة ترجع.");
    }
    return;
  }
  const isDoc = !!(msg.document || msg.photo);
  if (isDoc && placeholderId && !CAPTURE) {
    try { await tg(env, "editMessageText", { chat_id: chatId, message_id: placeholderId, text: "بقرأ الملف…" }); } catch (e) {}
  }
  const built = await buildParts(env, msg);
  const parts = built.parts;
  const note = built.note;
  if (voiceAsk) {
    parts.push({ type: "text", text: "[المستخدم طلب رد صوتي. رد بجملة قصيرة تنفع تتقال بالصوت.]" });
  }

  // ملاحظة صوتية: نفكّها نص الأول، ولو كانت أمر حفظ/تذكير/مهمة ننفذه على طول
  if (!text && parts.some((p) => p.type === "audio")) {
    try {
      const tr = await transcribe(env, parts);
      if (tr) {
        if (CAPTURE) CAPTURE.push(`[تفريغ صوتي: ${tr.slice(0, 120)}]`);
        if (/^\s*(?:احفظ|سجل|ضيف مهمة|أضف مهمة|فكرني|ذكرني|تتبع عادة|خلصت|صرفت|شربت)/.test(tr)) {
          const handled = await features.handleFeature(env, {
            chatId, text: tr, kv: env.STATE, send: (m) => sendText(env, chatId, m),
          });
          if (handled) return;
        }
      }
    } catch (e) { /* نكمل بالصوت زي ما هو */ }
  }

  // كاش إجابة للسؤال المتكرر لنفس المستخدم
  const cacheKey = `ans:${chatId}:${await sha256hex((text || "").trim().toLowerCase()).then((h) => h.slice(0, 24))}`;
  let reply = "";
  let newId = state.iid;
  let ctx2 = null;
  try {
    const simpleShort = (text || "").split(/\s+/).filter(Boolean).length <= 6;
    const cachedAns = simpleShort ? null : await kv.get(cacheKey);
    if (cachedAns) {
      reply = cachedAns;
      if (CAPTURE) CAPTURE.push("[من الكاش]");
      newId = state.iid;
    }
  } catch (e) {}
  try {
    const hasAudio = parts.some((p) => p.type === "audio");
    const pref = (await kv.get(`model:${chatId}`).catch(() => null)) || "auto";
    const histLines = (state.turns || []).slice(-MAX_TURNS * 2).map(([who, what]) => `${who}: ${what}`).join("\n");
    const history = [state.summary ? `ملخص الكلام القديم: ${state.summary}` : "", histLines].filter(Boolean).join("\n");
    const lastBot = [...(state.turns || [])].reverse().find((t) => t[0] === "النسر العظيم")?.[1] || "";
    const memText = [profileText(profile, subRec), memory.join("\n")].filter(Boolean).join("\n");
    // كشف الحلقة: نفس الكلمة القصيرة اتكررت، أو البوت سأل سؤال توضيحي مرتين ورا بعض
    let loopNote = "";
    try {
      const clean = (x) => normalizeAr(String(x || "")).replace(/[؟?.,،!:؛]/g, " ").replace(/\s+/g, " ").trim();
      const normNow = clean(text);
      const wordsNow = normNow.split(" ").filter(Boolean);
      const shortNow = wordsNow.length > 0 && wordsNow.length <= 3;
      const uTurns = (state.turns || []).filter((t) => t[0] !== "النسر العظيم").map((t) => clean(t[1]));
      const prevUser = uTurns.length ? uTurns[uTurns.length - 1] : "";
      const bTurns = (state.turns || []).filter((t) => t[0] === "النسر العظيم").slice(-2).map((t) => String(t[1] || "").trim());
      const botAskedTwice = bTurns.length === 2 && bTurns.every((x) => /[؟?]\s*$/.test(x));
      if (shortNow && ((prevUser && normNow === prevUser) || botAskedTwice)) {
        loopNote = "\n\n⚠️ المستخدم واقف يكرر نفس الكلمة القصيرة («" + normNow.slice(0, 40) + "») — ده مش سؤال جديد. ممنوع تسأله سؤال توضيحي تاني ولا تعيد سؤال سابق. اختار أنت الاتجاه الأقرب من كلامه وابدأ التنفيذ فورًا، أو اعرض ٣ اختيارات مرقّمة (١ ٢ ٣) يختار منها برقم.";
        if (CAPTURE) CAPTURE.push("[حلقة: منع سؤال توضيحي مكرر]");
      }
    } catch (e) {}
    const styleX = contentHint(text) + styleHint(text) + ((access.plan && access.plan !== "free")
      ? "\n\nالطول: هو مشترك، فادّي تفاصيل وشرح أعمق من المعتاد (أمثلة وخطوات) طول ما السؤال محتاج، وبس لما يفيده."
      : "\n\nالطول: رد كامل ومفيد زي ما السؤال محتاج — يطول لو محتاج شرح، ويقصر لو السؤال بسيط. ممنوع تقطع الفكرة في نصها.")
      + (lastBot ? `\n\nآخر رد قلته له كان: «${lastBot.slice(0, 200)}» — متكررش نفس الجمل ولا نفس النصايح اللي فيه.` : "")
      + (/^\s*(كمّل|كمل|كملها|كمّلها|continue)\s*[.،!]*\s*$/i.test(text) ? "\n\nهو بيقول «كمّل»: كمّل نفس الموضوع من النقطة اللي وقفت عندها، من غير ما تعيد اللي قلته." : "") + loopNote;
    const audioM = hasAudio ? (env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite") : null;
    ctx2 = { memText, history, styleX, audioM, pref };
    let firstPaint = 0;
    const stuckTimer = setTimeout(async () => {
      if (firstPaint || CAPTURE) return;
      try {
        if (placeholderId && placeholderId !== -1) {
          await tg(env, "editMessageText", { chat_id: chatId, message_id: placeholderId, text: "لسه بجهز الرد…" });
        }
      } catch (e) {}
    }, 8000);
    const thinkingTimer = setTimeout(() => {}, 1);   // اتشالت: مفيش «بفكر…» بعد الثواني
    const onPartial = async (partial) => {
      if (env && env.__ONPARTIAL) { try { env.__ONPARTIAL(partial); } catch (e) {} }
      clearTimeout(thinkingTimer);
      clearTimeout(stuckTimer);
      if (!firstPaint) {
        firstPaint = Date.now() - t0;
        if (CAPTURE) CAPTURE.push(`[أول كلام حقيقي بعد ${firstPaint}ms]`);
      }
      if (!placeholderId) {
        placeholderId = await sendPlaceholder(env, chatId, partial.slice(0, 3500) || "…");
      } else if (!CAPTURE) {
        await tg(env, "editMessageText", { chat_id: chatId, message_id: placeholderId, text: mdToHtml(partial.slice(0, 3500)), parse_mode: "HTML" });
      }
    };
    if (CAPTURE) CAPTURE.push(`[t pre-model=${Date.now() - t0}ms]`);
    const out = reply ? { text: reply, id: state.iid } : await answerWithChain(env, parts, memText, state.iid, access.maxOut,
                                 chatId === owner, text, audioM, pref, history, styleX, onPartial);
    clearTimeout(stuckTimer);
    reply = out.text;
    newId = out.id || state.iid;
    usedModel = String(out.model || "");
    // حماية جودة الرد: قصير جدًا / تكرار / مش بالعربي رغم إن السؤال عربي
    const badReason = badReply(reply, text);
    if (badReason) {
      if (CAPTURE) CAPTURE.push(`[حماية الرد: ${badReason} | ${String(reply).slice(0, 50)}]`);
      try {
        const day = (await features.cairoDayStr ? features.cairoDayStr() : "");
        const g = (await docGet(env, "GUARDSTATS")) || {};
        const cnt = { ...(g.guards || {}) };
        cnt[day] = (cnt[day] || 0) + 1;
        await docPatch(env, "GUARDSTATS", { guards: cnt });
      } catch (e) {}
      let retry = "";
      try {
        const out3 = await answerWithChain(env, parts, ctx2 ? ctx2.memText : memText, null, access.maxOut,
          chatId === owner, text, ctx2 ? ctx2.audioM : audioM, "auto", ctx2 ? ctx2.history : history, ctx2 ? ctx2.styleX : styleX);
        retry = out3 && out3.text ? out3.text : "";
      } catch (e) { retry = ""; }
      reply = retry && !badReply(retry, text) ? retry : "معلش، مش قادر أرد دلوقتي كويس. جرّب تاني بعد لحظة.";
    }
  } catch (err) {
    try { clearTimeout(stuckTimer); } catch (e) {}
    // محاولة تانية بعد لحظة: الموديلات أحيانًا بترفض دفعة واحدة (503) وبترجع بعد ثانية
    let ok2 = false;
    if (ctx2) {
      try {
        const out2 = await answerWithChain(env, parts, ctx2.memText, null, access.maxOut,
          chatId === owner, text, ctx2.audioM, "auto", ctx2.history, ctx2.styleX);
        if (out2 && out2.text) { reply = out2.text; newId = state.iid; ok2 = true; }
      } catch (e2) { /* لسه واقف */ }
    }
    if (!ok2) {
      await sendText(env, chatId, "الشبكة عندي وقعت لحظة. ابعت الرسالة تاني وهترد عادي.");
      return;
    }
  }

  // حماية الفتوى: مسألة دينية اتجاوبت من موديل غير جوجل (جرو/Workers AI) = محتوى غير موثوق، مننشرش حكم غلط
  if (RELIGIOUS_RE.test(text) && !CONTENT_RE.test(text) && usedModel && !/^gemini/.test(usedModel)) {
    if (CAPTURE) CAPTURE.push(`[حماية الدين: موديل ${usedModel} — اتستبدل برد آمن]`);
    reply = "مش قادر أتأكد من المصدر الشرعي دلوقتي. اسألني تاني بعد شوية وأنا أجاوبك بمصدر من القرآن أو الصحيحين.";
  }
  const { clean: cleanRaw, facts } = splitReply(reply || "");
  const hf = (RELIGIOUS_RE.test(text) && !CONTENT_RE.test(text)) ? await checkHadiths(env, cleanRaw, chatId) : { text: cleanRaw, changed: 0, used: [] };
  const clean = hf.text;
  if (CAPTURE && (hf.changed || hf.used.length)) {
    CAPTURE.push(`[أحاديث: مثبت ${hf.used.length} | مرفوض ${hf.changed}]`);
    for (const u of hf.used) CAPTURE.push(`  ✔ ${u.book} ${u.number}`);
  }
  const finalText = clean || "مش عارف ليه مردتش. جرّب تبعتها تاني.";
  if (facts.length) {
    for (const fact of facts) if (!memory.includes(`- ${fact}`)) memory.push(`- ${fact}`);
    // الذاكرة بتتحفظ في الـDO
  }
  await saveProfile(env, chatId, profile, facts, note || text);
  // كاش الإجابات اتقفل مؤقتًا عشان حد الكتابة اليومي في KV

  const wantsVoiceRaw = voiceMode === "always"
    || (voiceMode === "voice" && (msg.voice || msg.audio || msg.video_note));
  // الفويس للمشتركين بس، وبيتحسب من حصة الفويس اليومية
  // الفويس متاح للكل حسب المتاح في اليوم (والحصة العامة محجوز جزء منها لصاحب البوت)
  const wantsVoice = (wantsVoiceRaw || voiceAsk) && (await billing.consume(env, chatId, "voice")).ok;
  if (wantsVoice) {
    // النص يطلع على طول، والصوت بيتجهز في نفس الوقت
    let ttsErr = null;
    const ttsPromise = synthesize(env, finalText).catch((e) => { ttsErr = e; return null; });
    await sendText(env, chatId, finalText);
    const audio = await ttsPromise;
    if (audio) {
      try { await sendVoice(env, chatId, audio.b64, audio.mime, audio.name); } catch (err) { /* النص وصل خلاص */ }
    } else if (ttsErr) {
      // الصوت مش متاح: نسيب الرد نص بس. ممنوع نطفي وضع الصوت —
      // لو الحصة اليومية خلصت، الصوت لازم يرجع لوحده بكرة.
      if (ttsErr.allQuota) {
        try {
          const day = new Date().toISOString().slice(0, 10);
          const last = await kv.get(`voicenotice:${chatId}`);
          if (last !== day) {
            await sput(env, `voicenotice:${chatId}`, day, { expirationTtl: 60 * 60 * 48 });
            await sendText(env, chatId, "الصوت مش متاح دلوقتي (حصة جوجل اليومية خلصت). الصوت بيرجع بكرة الساعة ١٠ الصبح.");
          }
        } catch (e) {}
      }
    }
  } else {
    const kb = await buildKb(env, chatId, finalText, localSuggest(text, finalText));
    const mid = placeholderId ? await editTextKb(env, chatId, placeholderId, finalText, kb)
                              : await sendTextKb(env, chatId, finalText, kb);
    void mid;
  }

  const who = chatId === owner ? "إبراهيم" : "المستخدم";
  const turns = (state.turns || []).concat([[who, note.slice(0, 1200)], ["النسر العظيم", finalText.slice(0, 900)]]);
  let summary = state.summary || "";
  let kept = turns;
  if (turns.length > MAX_TURNS * 2) {
    const old = turns.slice(0, turns.length - MAX_TURNS * 2);
    kept = turns.slice(-MAX_TURNS * 2);
    // نلخّص القديم في سطرين بالكتير بدل ما الذاكرة تكبر بلا حد
    try {
      const oldText = old.map(([a, b]) => `${a}: ${b}`).join("\n").slice(-3000);
      const out = await geminiCall(env,
        [{ type: "text", text: `لخّص المحادثة دي في سطرين بالكتير، بالعامية المصرية، وركز على الحقائق المهمة عن المستخدم:\n${oldText}` }],
        "", null, 160, false, env.GEMINI_MODEL || "gemini-3.1-flash-lite", 8000);
      if (out.text) summary = (summary ? summary + " " : "") + out.text.replace(/\[\[حفظ:[^\]]*\]\]/g, "").trim();
      summary = summary.slice(-600);
    } catch { summary = summary.slice(-600); }
  }
  // الحالة بتتحفظ في الـDO (KV له حد كتابة يومي 1000)
  await docPatch(env, chatId, {
    iid: newId, turns: kept, summary, facts: memory,
    profile: { name: profile?.name || "", username: profile?.username || "", facts: profile?.facts || [], prefs: profile?.prefs || [], topics: profile?.topics || [] },
  });
}

// ---------------------------------------------------------------- fetch

export default {
  async scheduled(event, env, ctx) {
    // مفيش كتابة KV هنا: الكرون بيشتغل كل دقيقة، وكتابة نبضة كل دقيقة = ١٤٤٠ كتابة/يوم = فوق حد KV المجاني (١٠٠٠)
    const cron = String(event?.cron || "");
    if (cron === "0 7 * * *") { ctx.waitUntil(billing.dailyCheck(env)); return; }
    if (cron === "0 8 * * *") { ctx.waitUntil(features.runCron(env, "daily")); return; }
    ctx.waitUntil(features.runCron(env, "reminders"));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // واتساب (Meta Cloud API) — webhook، بيشتغل بس لما الإعدادات تتسجل
    if (url.pathname === "/wa/webhook") {
      try { return await handleWaWebhook(request, env, url); }
      catch (e) { return json({ ok: false, error: String(e).slice(0, 200) }, 500); }
    }

    // تطبيق الويب القابل للتثبيت — نفس البوت ونفس الباك-إند
    const appRes = await appapi.handleApp(request, env, ctx, url, { handleMessage, docGet });
    if (appRes) return appRes;

    if (url.pathname === "/tickstart") {
      try {
        const id = env.TICKER.idFromName("main");
        const stub = env.TICKER.get(id);
        const r = await stub.fetch("https://ticker/start");
        return json({ ok: true, ticker: await r.json() });
      } catch (e) { return json({ ok: false, error: String(e).slice(0, 200) }, 500); }
    }
    if (url.pathname.startsWith("/site/")) {
      const segs = url.pathname.slice(6).split("/");
      const sid = (segs[0] || "").replace(/[^a-zA-Z0-9]/g, "");
      const sub = segs[1] || "";
      let page = null;
      try { page = sid ? await env.STATE.get(`site:${sid}`) : null; } catch (e) {}
      if (!page) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      if (!sub && !url.pathname.endsWith("/")) {
        return Response.redirect(`https://${url.host}/site/${sid}/`, 302);
      }
      if (sub === "manifest.webmanifest") {
        const t = ((page.match(/<title[^>]*>([^<]{1,60})<\/title>/i) || [])[1] || "تطبيقي").trim();
        const icon = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="36" fill="#0b0b0d"/><text x="96" y="126" font-size="96" text-anchor="middle" fill="#e9c88a">🦅</text></svg>');
        const man = { name: t, short_name: t.slice(0, 12), start_url: `/site/${sid}/`, scope: `/site/${sid}/`, display: "standalone", background_color: "#0b0b0d", theme_color: "#0b0b0d", dir: "rtl", lang: "ar", icons: [{ src: icon, sizes: "192x192", type: "image/svg+xml", purpose: "any" }] };
        return new Response(JSON.stringify(man), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "no-store" } });
      }
      if (sub === "sw.js") {
        const sw = `const C="site-${sid}";self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));self.addEventListener("fetch",e=>{if(e.request.method!=="GET")return;e.respondWith(caches.open(C).then(c=>c.match(e.request).then(r=>r||fetch(e.request).then(n=>{try{c.put(e.request,n.clone())}catch(_){}return n}).catch(()=>r))))});`;
        return new Response(sw, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" } });
      }
      if (sub && sub !== "") return new Response("Not found", { status: 404 });
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" } });
    }

    if (url.pathname === "/healthz") {
      return json({ ok: true, build: "2026-12-16T15:31Z", model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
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
    if (url.pathname === "/eagleput" && request.method === "POST") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) {
        return json({ ok: false }, 403);
      }
      let body = {};
      try { body = await request.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
      const name = String(body.name || "").replace(/[^a-z0-9._-]/gi, "");
      const b64 = String(body.b64 || "");
      if (!/^eagle-[a-z0-9]+\.jpg$/i.test(name) || !b64) return json({ ok: false, error: "bad input" }, 400);
      const CH = 90000;
      const n = Math.ceil(b64.length / CH);
      for (let i = 0; i < n; i++) {
        await docPatch(env, `eg:${name}:${i}`, { c: b64.slice(i * CH, (i + 1) * CH) });
      }
      await docPatch(env, `eg:${name}:meta`, { n, m: "image/jpeg", bytes: Math.round((b64.length * 3) / 4), at: Date.now() });
      return json({ ok: true, name, chunks: n, bytes: Math.round((b64.length * 3) / 4) });
    }

    if (url.pathname === "/t2") {
      if (!env.TEST_SECRET || request.headers.get("x-secret") !== env.TEST_SECRET) {
        return json({ ok: false }, 403);
      }
      const q = url.searchParams;
      let postText = "";
      if (request.method === "POST") { try { postText = (await request.text()).slice(0, 4000); } catch (e) {} }
      const text = q.get("text") || postText || "";
      const b64in = q.get("b64") || "";
      const mime = q.get("mime") || "";
      const kind = q.get("kind") || "document";
      const msg = {
        message_id: Math.floor(Math.random() * 1e9),
        chat: { id: q.get("chat") || "test-999" },
        text: b64in ? "" : text,
        caption: b64in ? text : "",
      };
      if (q.get("fwd")) msg.forward_origin = { type: "channel", chat: { id: -1001234567890, title: "Test Channel", type: "channel" }, message_id: 1 };
      if (q.get("replytext")) msg.reply_to_message = { message_id: 2, text: q.get("replytext") };
      if (q.get("lang")) msg.from = { id: Number(q.get("chat")) || 1, language_code: q.get("lang"), first_name: "T" };
      if (b64in && kind === "photo") msg.photo = [{ file_id: "TEST", width: 1024, height: 1024, mime_type: mime, __b64: b64in }];
      else if (b64in) msg[kind] = { file_id: "TEST", file_size: Math.round((b64in.length * 3) / 4), mime_type: mime, __b64: b64in };
      const fakeSize = Number(q.get("size") || 0);
      if (fakeSize && msg[kind]) msg[kind] = { ...msg[kind], file_size: fakeSize };
      const t0 = Date.now();
      const testChat = q.get("chat") || "test-999";
      const testEnv = { ...env, OWNER_CHAT_ID: testChat };
      if (q.get("failfast")) testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz";
      if (q.get("awaiting")) {
        await sput(env, `awaiting:${testChat}`, JSON.stringify({ plan: q.get("awaiting"), at: Date.now() }));
      }
      if (q.get("free")) { testEnv.OWNER_CHAT_ID = "someone-else"; }
      if (q.get("nogroq") !== "0") testEnv.GROQ_API_KEY = "";   // الاختبارات مش تستهلك حصة جرو
      if (q.get("plus")) {
        await billing.grant(env, testChat, 30, "test");
        testEnv.OWNER_CHAT_ID = "someone-else";
      }
      if (q.get("failgemini")) {
        testEnv.GEMINI_MODEL = "gemini-bogus-1";
        testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2";
        testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3";
      }
      if (q.get("failall")) { testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz"; testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2"; testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3"; testEnv.GROQ_MODEL = "bogus/groq-1"; testEnv.GROQ_MODEL_2 = "bogus/groq-2"; }
      CAPTURE = [];
      globalThis.__CAPTURE = CAPTURE;
      globalThis.__TG_CAPTURE = [];
      try {
        await handleMessage(testEnv, msg);
        const out = CAPTURE;
        CAPTURE = null;
        globalThis.__CAPTURE = null;
        const calls = globalThis.__TG_CAPTURE || [];
        globalThis.__TG_CAPTURE = null;
        return json({ ok: true, ms: Date.now() - t0, mapped: mapBareCommand(text), sent: out, calls });
      } catch (err) {
        CAPTURE = null;
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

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
        chat: { id: q.get("chat") || "test-999" },
        text: b64in ? "" : text,
        caption: b64in ? text : "",
      };
      if (b64in && kind === "photo") msg.photo = [{ file_id: "TEST", width: 1024, height: 1024, mime_type: mime, __b64: b64in }];
      else if (b64in) msg[kind] = { file_id: "TEST", file_size: Math.round((b64in.length * 3) / 4), mime_type: mime, __b64: b64in };
      const fakeSize = Number(q.get("size") || 0);
      if (fakeSize && msg[kind]) msg[kind] = { ...msg[kind], file_size: fakeSize };
      const t0 = Date.now();
      const testChat = q.get("chat") || "test-999";
      const testEnv = { ...env, OWNER_CHAT_ID: testChat };
      if (q.get("failfast")) testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz";
      if (q.get("awaiting")) {
        await sput(env, `awaiting:${testChat}`, JSON.stringify({ plan: q.get("awaiting"), at: Date.now() }));
      }
      if (q.get("free")) { testEnv.OWNER_CHAT_ID = "someone-else"; }
      if (q.get("nogroq") !== "0") testEnv.GROQ_API_KEY = "";   // الاختبارات مش تستهلك حصة جرو
      if (q.get("plus")) {
        await billing.grant(env, testChat, 30, "test");
        testEnv.OWNER_CHAT_ID = "someone-else";
      }
      if (q.get("failgemini")) {
        testEnv.GEMINI_MODEL = "gemini-bogus-1";
        testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2";
        testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3";
      }
      if (q.get("failall")) { testEnv.GEMINI_MODEL = "gemini-bogus-model-xyz"; testEnv.GEMINI_MODEL_STRONG = "gemini-bogus-2"; testEnv.GEMINI_MODEL_FALLBACK = "gemini-bogus-3"; testEnv.GROQ_MODEL = "bogus/groq-1"; testEnv.GROQ_MODEL_2 = "bogus/groq-2"; }
      CAPTURE = [];
      globalThis.__CAPTURE = CAPTURE;
      globalThis.__TG_CAPTURE = [];
      try {
        await handleMessage(testEnv, msg);
        const out = CAPTURE;
        CAPTURE = null;
        globalThis.__CAPTURE = null;
        const calls = globalThis.__TG_CAPTURE || [];
        globalThis.__TG_CAPTURE = null;
        return json({ ok: true, ms: Date.now() - t0, mapped: mapBareCommand(text), sent: out, calls });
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
      const tChat = url.searchParams.get("chat") || "tts-test";
      const t0 = Date.now();
      // أي اختبار صوت بيتحسب من نفس العدّاد اليومي — مش من حصة إبراهيم
      let vq = null;
      try { vq = await billing.consume(env, tChat, "voice"); } catch (e) { vq = { ok: true }; }
      if (vq && vq.ok === false) {
        return json({ ok: false, blocked: "quota", reason: vq.reason || "voice", ms: Date.now() - t0,
                      note: "الحصة اليومية خلصت — مفيش أي طلب اتبعت لجوجل" }, 429);
      }
      try {
        const a = await synthesize(env, text);
        return json({ ok: true, ms: Date.now() - t0, voice: a.voice || "charon", mime: a.mime,
                      bytes: Math.round((a.b64.length * 3) / 4), b64: a.b64 });
      } catch (err) {
        return json({ ok: false, ms: Date.now() - t0, error: String(err).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === "/cbtest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const q = url.searchParams;
      const chat = q.get("chat") || "mt-1";
      const update = {
        update_id: 1,
        callback_query: {
          id: "cb-test",
          from: { id: Number(chat) || chat },
          message: { message_id: 42, chat: { id: Number(chat) || chat } },
          data: q.get("data") || "model:auto",
        },
      };
      CAPTURE = [];
      globalThis.__CAPTURE = CAPTURE;
      const handled = update.callback_query.data.startsWith("model:")
        ? (await (async () => {
            const cb = update.callback_query;
            const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
            const pref = String(cb.data).slice(6);
            if (MODEL_LABELS[pref] || MODEL_OPTIONS(env).some((o) => o.key === pref)) {
              await sput(env, `model:${chatId}`, pref);
              CAPTURE.push(`تم التبديل ✅ الموديل بقى: ${lbl}\nهتشتغل بيه من أول رسالة جاية.`);
            }
            return true;
          })())
        : false;
      const out = CAPTURE; CAPTURE = null; globalThis.__CAPTURE = null;
      const stored = await sget(env, `model:${chat}`);
      return json({ ok: true, handled, stored, sent: out });
    }

    if (url.pathname === "/dailycheck") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const sent = await features.runCron(env, "daily");
      return json({ ok: true, day: features.cairoDayStr(), sent: sent.length });
    }
    if (url.pathname === "/subcheck") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const stampKey = `subsent:${features.cairoDayStr()}`;
      if (await sget(env, stampKey)) return json({ ok: true, skipped: "already" });
      await sput(env, stampKey, "1", { expirationTtl: 172800 });
      await billing.dailyCheck(env);
      return json({ ok: true, day: features.cairoDayStr() });
    }
    if (url.pathname === "/pstats") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const day = new Date().toISOString().slice(0, 10);
      const gdoc = (await docGet(env, "GUARDSTATS")) || {};
      const out = { guards: (gdoc.guards || {}) };
      for (const p of PROVIDERS) {
        const st = (await env.STATE.get(`pstat:${day}:${p.name}`, "json")) || { ok: 0, fail: 0, ttft: 0, n: 0 };
        out[p.name] = { key: !!providerKey(env, p), down: (PROVIDER_DOWN[p.name] || 0) > Date.now(), ok: st.ok, fail: st.fail,
                        avg_ttft: st.n ? Math.round(st.ttft / st.n) : null };
      }
      out.gemini = { key: !!env.GEMINI_API_KEY };
      return json({ ok: true, day, providers: out });
    }
    if (url.pathname === "/aitest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const q = url.searchParams.get("q") || "ايه عاصمة مصر؟";
      const model = url.searchParams.get("model") || "@cf/meta/llama-3.1-8b-instruct";
      const t0 = Date.now();
      try {
        const out = await env.AI.run(model, { messages: [{ role: "user", content: q }], max_tokens: 200 });
        return json({ ok: true, model, ms: Date.now() - t0, text: (out.response || "").slice(0, 400) });
      } catch (e) {
        return json({ ok: false, model, ms: Date.now() - t0, error: String(e).slice(0, 200) }, 500);
      }
    }
    if (url.pathname === "/remtest") {
      if (env.WEBHOOK_SECRET && request.headers.get("x-secret") !== env.WEBHOOK_SECRET) return json({ ok: false }, 403);
      const sent = await features.runCron(env, "reminders");
      return json({ ok: true, sent });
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
    if (update.callback_query && String(update.callback_query.data || "").startsWith("model:")) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
      const pref = String(cb.data).slice(6);
      const lbl = MODEL_LABELS[pref] || MODEL_OPTIONS(env).find((o) => o.key === pref)?.label;
      if (lbl) {
        await sput(env, `model:${chatId}`, pref);
        await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `تم: ${lbl}` });
        const kb = {
          inline_keyboard: [[
            { text: `${pref === "auto" ? "✅ " : ""}تلقائي (حسب السؤال)`, callback_data: "model:auto" },
          ], [
            { text: `${pref === "fast" ? "✅ " : ""}سريع (أسرع رد)`, callback_data: "model:fast" },
            { text: `${pref === "strong" ? "✅ " : ""}أقوى (أعلى جودة)`, callback_data: "model:strong" },
          ]],
        };
        if (CAPTURE) {
          CAPTURE.push(`تم التبديل ✅ الموديل بقى: ${lbl}\nهتشتغل بيه من أول رسالة جاية.`);
        } else if (cb.message?.message_id) {
          await tg(env, "editMessageText", {
            chat_id: chatId, message_id: cb.message.message_id,
            text: `تم التبديل ✅ الموديل بقى: ${lbl}\nهتشتغل بيه من أول رسالة جاية.`,
            reply_markup: kb,
          });
        }
      }
      return json({ ok: true });
    }

    if (update.callback_query && String(update.callback_query.data || "").startsWith("sug:")) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
      const idx = Number(String(cb.data).slice(4)) || 0;
      const list = (await sget(env, `sug:${chatId}`, "json")) || [];
      const choice = list[idx];
      await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: choice ? `اخترت: ${choice}` : "مش متاح" });
      if (choice) ctx.waitUntil(handleMessage(env, { message_id: Math.floor(Math.random() * 1e9), chat: { id: chatId }, text: choice, from: cb.from }));
      return json({ ok: true });
    }

    if (update.callback_query && String(update.callback_query.data || "").startsWith("opt:")) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
      const idx = Number(String(cb.data).slice(4)) || 0;
      const opts = (await sget(env, `opts:${chatId}`, "json")) || [];
      const choice = opts[idx];
      await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: choice ? `اخترت: ${choice}` : "مش متاح" });
      if (choice) {
        ctx.waitUntil(handleMessage(env, { message_id: Math.floor(Math.random() * 1e9), chat: { id: chatId }, text: choice, from: cb.from }));
      }
      return json({ ok: true });
    }

    if (update.callback_query && String(update.callback_query.data || "").startsWith("act:")) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || "");
      const act = String(cb.data).slice(4);
      const kv = env.STATE;
      const state = (await kv.get(`chat:${chatId}`, "json")) || { turns: [] };
      const lastUser = [...(state.turns || [])].reverse().find((t) => t[0] !== "النسر العظيم")?.[1] || "";
      const lastBot = [...(state.turns || [])].reverse().find((t) => t[0] === "النسر العظيم")?.[1] || "";
      await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
      if (act === "voice") {
        try {
          const a = await synthesize(env, lastBot || "أنا معاك.");
          await sendVoice(env, chatId, a.b64, a.mime, a.name);
        } catch { await sendText(env, chatId, "الصوت مش راضي يتولّد دلوقتي."); }
        return json({ ok: true });
      }
      const hint = act === "ex"
        ? "\n\nهو طلب مثال: ادّي مثال واحد واضح وقصير على اللي شرحته، من غير ما تعيد الشرح."
        : "\n\nهو طلب توضيح أكتر: زوّد تفصيل أوضح على اللي قلته، من غير ما تعيد نفس الكلام.";
      try {
        const out = await answerWithChain(env, [{ type: "text", text: lastUser || "وضّح أكتر" }], "", null, 900, chatId === String(env.OWNER_CHAT_ID || ""), lastUser, null, "auto", `ردك السابق: ${lastBot.slice(0, 300)}`, hint);
        if (out.text) await sendTextKb(env, chatId, out.text, QUICK_KB);
      } catch { await sendText(env, chatId, "الشبكة وقعت لحظة، جرّب تاني."); }
      return json({ ok: true });
    }

    if (await billing.handleUpdate(env, update)) return json({ ok: true });
    if (update.message) ctx.waitUntil(handleMessage(env, update.message));
    return json({ ok: true });
  },
};
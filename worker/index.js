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

async function sendText(env, chatId, text) {
  for (const chunk of splitMessage(text)) {
    await tg(env, "sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true });
  }
}

async function ttsMp3(env, text) {
  const body = {
    model: env.TTS_MODEL || "gemini-3.8-flash-lite-tts",
    input: [{ type: "user_input", content: [{
      type: "text",
      text: text.slice(0, 700),
      annotations: [{ type: "speech_metadata", style: env.VOICE_STYLE || "deep, gravelly, heavy, confident and calm" }],
    }] }],
    response_format: { type: "audio", mime_type: "audio/mp3" },
    generation_config: { speech_config: [{ voice: env.VOICE_ID || "ar-eg-advisor-6" }] },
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

async function sendVoice(env, chatId, b64) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("voice", new Blob([bin], { type: "audio/mpeg" }), "reply.mp3");
  const res = await fetch(`${TG_API(env)}/sendVoice`, { method: "POST", body: form });
  const out = await res.json().catch(() => ({ ok: false }));
  if (out.ok) return true;
  // لو تليجرام رفض الفويس، نبعته كملف صوتي عادي
  const form2 = new FormData();
  form2.append("chat_id", String(chatId));
  form2.append("audio", new Blob([bin], { type: "audio/mpeg" }), "reply.mp3");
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

  let res = await fetch(GEMINI_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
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

const MAX_MEDIA_BYTES = 3_000_000; // حدود المعالج في الخطة المجانية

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
  if (msg.voice) media.push([msg.voice.file_id, "voice"]);
  if (msg.audio) media.push([msg.audio.file_id, "audio"]);
  if (msg.video_note) media.push([msg.video_note.file_id, "voice"]);
  if (msg.photo) {
    // نختار أكبر مقاس لحد 1280 بكسل: كفاية للفهم وأخف على المعالج
    const sorted = [...msg.photo].sort((a, b) => (a.width || 0) - (b.width || 0));
    const pick = sorted.find((p) => (p.width || 0) >= 900 && (p.width || 0) <= 1280) || sorted[Math.min(1, sorted.length - 1)];
    media.push([pick.file_id, "photo"]);
  }

  for (const [fileId, kind] of media) {
    try {
      const { buf, path } = await fetchTelegramFile(env, fileId);
      if (buf.length > MAX_MEDIA_BYTES) {
        parts.push({ type: "text", text: `[الملف اللي بعته (${kind}) كبير أوي عليّا، اطلب منه يبعته أقصر]` });
        continue;
      }
      if (kind === "photo") {
        parts.push({ type: "image", data: b64(buf), mime_type: guessMime(path, "image/jpeg") });
        note += " [صورة]";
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
  const built = await buildParts(env, msg);
  const parts = built.parts;
  const note = built.note;
  const voiceAsk = asksForVoice(text);
  if (voiceAsk) {
    parts.push({ type: "text", text: "[المستخدم طلب رد صوتي. رد بجملة قصيرة تنفع تتقال بالصوت.]" });
  }

  let reply = "";
  let newId = state.iid;
  try {
    const hasAudio = parts.some((p) => p.type === "audio");
    const out = await geminiCall(env, parts, memory.join("\n"), state.iid, access.maxOut,
                                 chatId === owner,
                                 hasAudio ? (env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite") : null);
    reply = out.text;
    newId = out.id || state.iid;
  } catch (err) {
    await sendText(env, chatId, `حصلت مشكلة عندي: ${String(err).slice(0, 120)}\nجرّب تاني بعد شوية.`);
    return;
  }

  const { clean, facts } = splitReply(reply || "");
  const finalText = clean || "مش عارف ليه مردتش. جرّب تبعتها تاني.";
  if (facts.length) {
    for (const fact of facts) if (!memory.includes(`- ${fact}`)) memory.push(`- ${fact}`);
    await kv.put(memKey, JSON.stringify(memory.slice(-60)));
  }

  const voiceMode = (await kv.get(`voice:${chatId}`)) || env.VOICE_REPLY || "voice";
  const bareVoiceAsk = /^\s*(فويس|صوت|voice|رد صوتي|رد بالصوت|عايز فويس|ابعت فويس|قول بصوتك)\s*[؟!.،]*\s*$/i.test(text);
  if (voiceAsk && access.plan !== "plus") {
    await sendText(env, chatId, "الرد الصوتي متاح في باقة النسر+ بس. تكتب /subscribe وتشوف الباقات.");
    if (bareVoiceAsk) return;
  }
  if (bareVoiceAsk && access.plan === "plus") {
    const okQuota = (await billing.consume(env, chatId, "voice")).ok;
    if (okQuota) {
      const line = "أنا معاك يا إبراهيم، قول اللي عندك وأنا هرد عليك بصوت.";
      try {
        const b64 = await ttsMp3(env, line);
        await sendText(env, chatId, line);
        await sendVoice(env, chatId, b64);
      } catch (e) {
        await sendText(env, chatId, /429|quota|rate limit/i.test(String(e))
          ? "الفويس مش متاح دلوقتي (حصة الصوت خلصت)، هرد عليك كتابة النهاردة. بكرة يرجع عادي."
          : "الصوت مش راضي يتولّد دلوقتي، هرد عليك كتابة.");
      }
    } else {
      await sendText(env, chatId, "حصة الفويس بتاعتك خلصت النهاردة، هرد عليك كتابة. بكرة ترجع.");
    }
    return;
  }
  const wantsVoiceRaw = voiceMode === "always"
    || (voiceMode === "voice" && (msg.voice || msg.audio || msg.video_note));
  // الفويس للمشتركين بس، وبيتحسب من حصة الفويس اليومية
  const wantsVoice = (wantsVoiceRaw || voiceAsk) && access.plan === "plus"
    && (await billing.consume(env, chatId, "voice")).ok;
  if (wantsVoice) {
    // النص يطلع على طول، والصوت بيتجهز في نفس الوقت
    let ttsErr = null;
    const ttsPromise = ttsMp3(env, finalText).catch((e) => { ttsErr = String(e); return null; });
    await sendText(env, chatId, finalText);
    const b64 = await ttsPromise;
    if (b64) {
      try { await sendVoice(env, chatId, b64); } catch (err) { /* النص وصل خلاص */ }
    } else if (/429|quota|rate limit|exceeded/i.test(ttsErr || "")) {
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      return json({ ok: true, model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
                    model_audio: env.GEMINI_MODEL_AUDIO || "gemini-3.5-flash-lite",
                    tts_model: env.TTS_MODEL || "gemini-3.8-flash-lite-tts",
                    voice: env.VOICE_ID || "charon",
                    voice_style: env.VOICE_STYLE || "calm, deep, clear, informative narration",
                    voice_reply: env.VOICE_REPLY || "voice",
                    billing: billing.flags(env) });
    }

    // فحص داخلي: بيستخدم نفس مسار Gemini ويوري الزمن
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

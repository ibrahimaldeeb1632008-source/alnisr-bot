/**
 * billing.js — بوابة اشتراك «النسر العظيم» (تليجرام + فودافون كاش + تليجرام ستارز)
 *
 * كل حاجة مقفولة افتراضيًا: PAYWALL_ENABLED=off يعني البوت يشتغل زي ما هو
 * (صاحب البوت بس). أول ما يتحول لـ on، البوت يفتح للناس بنظام:
 *   مجاني: عدد رسائل محدود في اليوم، بدون فويس، ردود قصيرة.
 *   النسر+ (مدفوع): رسائل أكتر + فويس + ردود أطول.
 *
 * الدفع:
 *   - فودافون كاش: تحويل يدوي، والمستخدم يضغط «حوّلت»، وصاحب البوت يوافق بزر.
 *   - تليجرام ستارز: فاتورة داخل تليجرام (currency XTR) وتتفعل لوحدها بعد الدفع.
 *
 * مفيش أي سر أو مفتاح هنا؛ كل الإعدادات من env الـWorker.
 */

const TG = (env) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;

function cleanMd(s) {
  return String(s || "").replace(/\*\*([^*\n]{1,300})\*\*/g, "$1").replace(/__([^_\n]{1,300})__/g, "$1").replace(/`([^`\n]{1,300})`/g, "$1").replace(/^\s*#{1,6}\s*/gm, "").replace(/[*_]{1,2}/g, "");
}

async function tg(env, method, payload) {
  if (env && env.__CAP) {
    const id = (env.__CAP_ID = (env.__CAP_ID || 1) + 1);
    const clean = { ...(payload || {}) };
    if (typeof clean.text === "string") clean.text = cleanMd(clean.text);
    env.__CAP.push({ method, payload: { ...clean, message_id: (payload && payload.message_id) || id } });
    return { ok: true, result: { message_id: (payload && payload.message_id) || id } };
  }
  if (globalThis.__TG_CAPTURE) {
    globalThis.__TG_CAPTURE.push({ method, chat_id: payload?.chat_id, text: payload?.text, reaction: payload?.reaction, buttons: payload?.reply_markup?.inline_keyboard?.flat().map((b) => b.text) });
    return { ok: true, result: { message_id: 1 } };
  }
  try {
    const res = await fetch(`${TG(env)}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch {
    return { ok: false };
  }
}

async function send(env, chatId, text, extra = {}) {
  if (globalThis.__CAPTURE) { globalThis.__CAPTURE.push(String(text)); return { ok: true }; }
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...extra,
  });
}

// ---------------------------------------------------------------- config

const num = (v, d) => (v === undefined || v === null || v === "" ? d : Number(v));

export function cfg(env) {
  return {
    on: String(env.PAYWALL_ENABLED || "off").toLowerCase() === "on",
    freeDaily: num(env.FREE_DAILY_MESSAGES, 100),
    freeMaxOut: num(env.FREE_MAX_OUT, 900),
    plusDaily: num(env.PLUS_DAILY_MESSAGES, 5000), // سقف أمان ضد السبام بس، مش حد فعلي
    plusVoiceDaily: num(env.PLUS_DAILY_VOICE, 3),
    freeVoiceDaily: num(env.FREE_DAILY_VOICE, 3),
    plusMaxOut: num(env.PLUS_MAX_OUT, 1500),
    // سقف الفويس لكل الناس في اليوم: الخطة المجانية عند جوجل بتسمح بـ10 طلبات TTS في اليوم
    voiceGlobalDaily: num(env.VOICE_GLOBAL_DAILY, 10),
    priceEgp: num(env.PRICE_EGP, 100),
    priceStars: num(env.PRICE_STARS, 200),
    starsEnabled: String(env.STARS_ENABLED || "off").toLowerCase() === "on",
    vfNumber: String(env.VODAFONE_CASH_NUMBER || "").trim(),
    support: String(env.SUPPORT_CONTACT || "").trim(),
    days: num(env.SUB_DAYS, 30),
    plans: [
      { id: "m1", label: "شهر", days: num(env.PLAN_30_DAYS, 30), egp: num(env.PLAN_30_PRICE, 150), was: num(env.PLAN_30_WAS, 200) },
      { id: "q3", label: "٣ شهور", days: num(env.PLAN_90_DAYS, 90), egp: num(env.PLAN_90_PRICE, 350), was: num(env.PLAN_90_WAS, 450) },
      { id: "h6", label: "٦ شهور", days: num(env.PLAN_180_DAYS, 180), egp: num(env.PLAN_180_PRICE, 690), was: num(env.PLAN_180_WAS, 980) },
      { id: "y1", label: "سنة", days: num(env.PLAN_365_DAYS, 365), egp: num(env.PLAN_365_PRICE, 970), was: num(env.PLAN_365_WAS, 1140) },
    ],
  };
}

/** هل المستخدم من مصر؟ بنعتمد على لغة واجهة تليجرام: عربي = نفترض مصر، وغير العربي = برة مصر. */
export function isEgypt(from) {
  const lc = String(from && from.language_code ? from.language_code : "").toLowerCase();
  if (!lc) return true;
  return lc.startsWith("ar");
}

/** باقة بالمعرّف، أو أول باقة لو مش موجود. */
function planOf(c, id) {
  return c.plans.find((p) => p.id === id) || c.plans[0];
}

/** حالة البوابة للتشخيص (/healthz) — من غير أي أسرار. */
export function flags(env) {
  const c = cfg(env);
  return {
    paywall: c.on ? "on" : "off",
    free_daily_messages: c.freeDaily,
    free_max_out: c.freeMaxOut,
    plus_daily_messages: c.plusDaily,
    plus_daily_voice: c.plusVoiceDaily,
    plus_max_out: c.plusMaxOut,
    voice_global_daily: c.voiceGlobalDaily,
    price_egp: c.priceEgp,
    price_stars: c.priceStars,
    stars: c.starsEnabled ? "on" : "off",
    vodafone_cash_set: Boolean(c.vfNumber),
    sub_days: c.days,
    plans: c.plans.map((p) => ({ id: p.id, days: p.days, egp: p.egp })),
  };
}

// ---------------------------------------------------------------- helpers

function cairoDay(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

const arNum = (n) => Number(n).toLocaleString("ar-EG", { useGrouping: false });

export function daysLeft(until) {
  return Math.max(0, Math.ceil((Number(until || 0) - Date.now()) / 86400000));
}

function arDate(ts) {
  return new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(ts));
}

async function ownerOf(env) {
  const fromEnv = (env.OWNER_CHAT_ID || "").trim();
  if (fromEnv) return fromEnv;
  return (await env.STATE.get("owner")) || "";
}

/** الاشتراك المخزّن للمستخدم، مع تطهير المنتهي. */
export async function sub(env, chatId) {
  const rec = (await env.STATE.get(`sub:${chatId}`, "json")) || null;
  if (!rec || !rec.until || rec.until < Date.now()) return { plan: "free", until: 0, source: rec?.source || "" };
  return rec;
}

export async function isPlus(env, chatId) {
  return (await sub(env, chatId)).plan === "plus";
}

/** يفعّل/يمدد الاشتراك. بيرجع التاريخ الجديد. */
export async function grant(env, chatId, days, source = "manual", meta = {}) {
  const c = cfg(env);
  const cur = await sub(env, chatId);
  const base = cur.plan === "plus" ? cur.until : Date.now();
  const d = Number(days);
  const safeDays = Number.isFinite(d) && d > 0 ? d : c.days; // ممنوع صفر أو سالب
  const until = base + safeDays * 86400 * 1000;
  await sput(env, `sub:${chatId}`, JSON.stringify({
    plan: "plus", until, source, since: cur.plan === "plus" ? cur.since || Date.now() : Date.now(), ...meta,
  }));
  return until;
}

export function activationText(until, planLabel = "") {
  const d = daysLeft(until);
  return `تم التفعيل ✅ النسر+ شغال لحد ${arDate(until)} — فاضل ${arNum(d)} يوم${planLabel ? ` (باقة ${planLabel})` : ""}.\nمفيش حدود على عدد الرسايل، ولو حبيت تجدد قولي «عايز أشترك».`;
}

export function expiryText() {
  return "اشتراكك في النسر+ خلص النهاردة، ورجعت للبلان المجاني (١٠ رسايل في اليوم).\nتجدد في أي وقت: قولي «عايز أشترك» وهتلاقي الباقات ورقم ڤودافون كاش.";
}

export function reminderText(until) {
  return `فاضل ${arNum(daysLeft(until))} أيام على آخر اشتراكك في النسر+ (لحد ${arDate(until)}).\nلو عايز تكمل من غير ما تقطع: قولي «عايز أشترك» وجدد.`;
}

export async function revoke(env, chatId) {
  await env.STATE.delete(`sub:${chatId}`);
}

/** حدود المستخدم اليوم. */
export async function limits(env, chatId) {
  const c = cfg(env);
  const owner = await ownerOf(env);
  // صاحب البوت مش هيتقفل عليه البوت بسبب عدّاد
  if (chatId === owner) {
    return { plan: "plus", daily: 1000, voiceDaily: 20, maxOut: 600, owner: true };
  }
  const plus = await isPlus(env, chatId);
  return {
    plan: plus ? "plus" : "free",
    daily: plus ? c.plusDaily : c.freeDaily,
    voiceDaily: plus ? c.plusVoiceDaily : c.freeVoiceDaily,
    maxOut: plus ? c.plusMaxOut : c.freeMaxOut,
  };
}

// عدادات الحصة بقت في الـDO بدل KV (حد الكتابة اليومي في KV = 1000)
let DOC_HELPERS = null;
export function setDocHelpers(get, patch) { DOC_HELPERS = { get, patch }; }

async function sput(env, k, v, o) { try { await sput(env, k, v, o); } catch (e) {} }

async function used(env, chatId, kind) {
  const v = await env.STATE.get(`use:${cairoDay()}:${chatId}:${kind}`);
  return Number(v || 0);
}

/** يستهلك رسالة/فويس من حصة اليوم. kind = "text" | "voice". */
export async function consume(env, chatId, kind = "text") {
  const c = cfg(env);
  if (DOC_HELPERS) {
    try {
      const lim = await limits(env, chatId);
      const cap = kind === "voice" ? lim.voiceDaily : lim.daily;
      const day = cairoDay();
      const doc = (await DOC_HELPERS.get(env, chatId)) || {};
      const cnt = (doc.cnt && doc.cnt.day === day) ? doc.cnt : { day, text: 0, voice: 0 };
      const now = kind === "voice" ? cnt.voice : cnt.text;
      if (cap > 0 && now >= cap) {
        return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: lim.plan === "plus" ? "safety" : "user" };
      }
      cnt[kind] = now + 1;
      await DOC_HELPERS.patch(env, chatId, { cnt });
      return { ok: true, used: now + 1, limit: cap, plan: lim.plan, kind };
    } catch (e) { /* نكمل على KV */ }
  }
  const lim = await limits(env, chatId);
  const cap = kind === "voice" ? lim.voiceDaily : lim.daily;
  const key = `use:${cairoDay()}:${chatId}:${kind}`;
  const now = await used(env, chatId, kind);
  if (cap <= 0 || now >= cap) {
    if (lim.plan === "plus") {
      const owner = await ownerOf(env);
      await send(env, chatId, `وصلت لحد الأمان النهاردة (${cap} رسالة) — ده حماية من الاستخدام الغريب بس. بكرة يرجع عادي، ولو محتاج حاجة ضروري كلّم صاحب البوت.`);
      if (owner && owner !== chatId) {
        await send(env, owner, `⚠️ ${chatId} وصل سقف الأمان النهاردة (${cap} رسالة).`);
      }
      return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: "safety" };
    }
    return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: "user" };
  }
  // حاجز أمان عام على مستوى البوت كله (مش لكل مستخدم): حماية من فاتورة أو حصة تفوت فجأة
  if (kind === "text") {
    const capKey = `use:${cairoDay()}:__all__:text`;
    const capNow = Number((await env.STATE.get(capKey)) || 0);
    const globalCap = num(env.GLOBAL_DAILY_CAP, 2500);
    const ownerId = String(env.OWNER_CHAT_ID || "");
    if (globalCap > 0 && capNow >= globalCap && String(chatId) !== ownerId) {
      const warnKey = `capwarn:${cairoDay()}`;
      if (!(await env.STATE.get(warnKey))) {
        await sput(env, warnKey, "1", { expirationTtl: 90000 });
        if (ownerId) await send(env, ownerId, `🚧 حاجز الأمان العام اشتغل النهاردة: ${capNow} رسالة (الحد ${globalCap}). البوت بيرد على الناس بـ«مزحوم» لحد بكرة.`);
      }
      return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: "crowded" };
    }
    await sput(env, capKey, String(capNow + 1), { expirationTtl: 90000 });
  }
  // سقف الفويس العام: مفيش معنى نبيع فويس أكتر من اللي جوجل بتسمح بيه في اليوم
  if (kind === "voice") {
    const gKey = `use:${cairoDay()}:__all__:voice`;
    const gNow = Number((await env.STATE.get(gKey)) || 0);
    // جزء من الحصة محجوز لصاحب البوت: حدوده بتتقدم على أي حد تاني
    const isOwner = String(env.OWNER_CHAT_ID || "") === String(chatId);
    const reserve = Math.min(c.voiceGlobalDaily, Math.max(0, num(env.VOICE_OWNER_RESERVE, Math.ceil(c.voiceGlobalDaily / 2))));
    const allowedForOthers = Math.max(0, c.voiceGlobalDaily - reserve);
    if (!isOwner && gNow >= allowedForOthers) {
      return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: "global" };
    }
    if (isOwner && gNow >= c.voiceGlobalDaily) {
      return { ok: false, used: now, limit: cap, plan: lim.plan, kind, reason: "global" };
    }
    await sput(env, gKey, String(gNow + 1), { expirationTtl: 90000 });
  }
  await sput(env, key, String(now + 1), { expirationTtl: 90000 });
  return { ok: true, used: now + 1, limit: cap, plan: lim.plan, kind };
}

/** ملخص حالة المستخدم. */
export async function status(env, chatId) {
  const lim = await limits(env, chatId);
  const s = await sub(env, chatId);
  return {
    plan: lim.plan,
    until: s.until || 0,
    textLeft: Math.max(0, lim.daily - (await used(env, chatId, "text"))),
    voiceLeft: Math.max(0, lim.voiceDaily - (await used(env, chatId, "voice"))),
    textLimit: lim.daily,
    voiceLimit: lim.voiceDaily,
  };
}

// ---------------------------------------------------------------- texts

const PAY = (c, eg = true) => {
  const starsLine = c.starsEnabled
    ? `\n2) تليجرام ستارز — ${c.priceStars} ⭐ من جوّه تليجرام.`
    : "";
  const plansLines = c.plans.map((p) => (p.was && p.was > p.egp
    ? `• ${p.label} — ${p.egp} جنيه بدل ${p.was} (خصم ${p.was - p.egp} جنيه) — ${p.days} يوم`
    : `• ${p.label} — ${p.egp} جنيه (${p.days} يوم)`)).join("\n");
  return `💳 *اشتراك النسر+*

*الباقات:*
${plansLines}

*المجاني:* ${c.freeDaily} رسالة في اليوم (مفتوح تقريبًا)، وفويس حسب المتاح في اليوم، وردود كاملة.
*النسر+:* مفيش حد على عدد الرسايل (فيه سقف أمان عالي جدًا ضد السبام بس)، والردود أطول، والفويس متاح حسب المتوفر في اليوم (صوت واحد ثابت للجميع، ولسه بيتظبط).

*طريقة الدفع:*
${eg ? `1) فودافون كاش — حوّل مبلغ الباقة على الرقم ده:
\`${c.vfNumber || "(لسه مش متظبط)"}\`
وبعد التحويل اضغط زر «حوّلت ✅» بتاع نفس الباقة تحت.` : "الدفع بفودافون كاش متاح جوه مصر بس. لو انت برة مصر كلّم صاحب البوت ونظبطها معاك."}${starsLine}`;
};

const UPGRADE_HINT = "خلصت رسايل النهاردة في النسخة المجانية. بكرة ترجع، أو اشترك في النسر+ وكمل على طول — قولي «عايز أشترك».";

// تليجرام بيطلب وجود /terms و/support قبل ما تشتغل البيع فعليًا
const TERMS = (c) => `الشروط — اشتراك النسر+

• الاشتراك ${c.days} يوم مقابل ${c.priceEgp} جنيه (أو ${c.priceStars} ⭐)، ومش بيتجدد تلقائيًا: انت اللي بتجدد بنفسك.
• الخدمة مساعد ذكاء اصطناعي: الردود ممكن تغلط، ومتاخدهاش كفتوى أو نصيحة طبية أو قانونية.
• اللي بيستخدم البوت مسؤوليته هو عن كلامه، وممنوع أي استخدام مخالف للقانون.
• لو الخدمة وقفت من عندنا، بيرجعلك الجزء المتبقي من المدة.
• مش بنبيع بياناتك ولا بنشاركها.
• تليجرام مش مسؤول عن أي مشتريات جوه البوت؛ الدعم عندنا إحنا.`;

const SUPPORT = (c) => (c.support
  ? `للشكاوى أو مشكلة في الدفع: ${c.support}`
  : "للشكاوى أو مشكلة في الدفع: كلّم صاحب البوت على تليجرام.");

// ---------------------------------------------------------------- commands

async function cmdSubscribe(env, chatId, from) {
  const c = cfg(env);
  const eg = isEgypt(from);
  const s = await sub(env, chatId);
  if (s.plan === "plus") {
    await send(env, chatId, `انت مشترك في النسر+ لحد ${arDate(s.until)} ✅\nلو عايز تعرف باقي كام يوم قولي «اشتراكي فاضل كام».`);
    return;
  }
  if (!eg) {
    await send(env, chatId, "الدفع بفودافون كاش متاح جوه مصر بس، ومش بناخد دفع من برة مصر دلوقتي. لو انت مصري وبرة البلد كلّم صاحب البوت ونظبطها معاك.");
    return;
  }
  const rows = [];
  if (c.vfNumber && eg) {
    for (const p of c.plans) {
      rows.push([{ text: `${p.label} — ${p.egp} ج · حوّلت ✅`, callback_data: `sent:${p.id}` }]);
    }
  }
  if (c.starsEnabled) rows.push([{ text: `تليجرام ستارز ${c.priceStars} ⭐`, callback_data: "pay:stars" }]);
  if (!rows.length) {
    await send(env, chatId, "الدفع لسه مش متظبط. كلّمني بعد شوية.");
    return;
  }
  await send(env, chatId, PAY(c, eg), { parse_mode: "Markdown", reply_markup: { inline_keyboard: rows } });
}

async function cmdStatus(env, chatId) {
  const st = await status(env, chatId);
  const c = cfg(env);
  if (!c.on) {
    await send(env, chatId, "البوابة مقفولة دلوقتي، البوت شغال من غير حدود.");
    return;
  }
  if (chatId === (await ownerOf(env))) {
    await send(env, chatId, `انت صاحب البوت، مفيش حدود عليك ✅\nالنهاردة استخدمت: ${st.textLimit - st.textLeft} رسالة، و${st.voiceLimit - st.voiceLeft} فويس.`);
    return;
  }
  if (st.plan === "plus") {
    await send(env, chatId, `النسر+ شغال لحد ${arDate(st.until)} — مفيش حدود ✅\n(فاضل ${arNum(daysLeft(st.until))} يوم على آخر الاشتراك)\nالفويس النهاردة: ${st.voiceLeft}.`);
    return;
  }
  await send(env, chatId, `النسخة المجانية: فاضل النهاردة ${st.textLeft} من ${st.textLimit} رسالة.\nالفويس: حسب المتاح في اليوم — لو الحصة فيها مكان هيرد صوت، وإلا هيرد كتابة.\nعايز حدود أعلى؟ قولي «عايز أشترك» وأنا أوريك الباقات.`);
}

async function startVodafone(env, chatId, plan, from) {
  const c = cfg(env);
  if (!isEgypt(from)) { await send(env, chatId, "الدفع بفودافون كاش متاح جوه مصر بس. لو انت برة مصر كلّم صاحب البوت ونظبطها معاك."); return; }
  const p = plan || planOf(c, null);
  if (!c.vfNumber) {
    await send(env, chatId, "الدفع بفودافون كاش لسه مش متظبط. جرّب تليجرام ستارز.");
    return;
  }
  await send(env, chatId, `باقة *${p.label}* — حوّل *${p.egp} جنيه* على فودافون كاش:\n\n\`${c.vfNumber}\`\n\nبعد التحويل اضغط الزر. الفلوس بتروح لصاحب البوت مباشرة، ومفيش أي عمولة زيادة.`, {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[{ text: "حوّلت ✅", callback_data: `sent:${p.id}` }]] },
  });
}

export async function setAwaiting(env, chatId, plan) {
  await sput(env, `awaiting:${chatId}`, JSON.stringify({
    plan: plan.id, egp: plan.egp, label: plan.label, at: Date.now(),
  }), { expirationTtl: 86400 * 3 });
}

/** بيرجع true لو الرسالة دي كانت جزء من استلام الإيصال (فمتكملش للموديل). */

// يقرا صورة الإيصال بالموديل ويطلع JSON: هل هي إيصال تحويل فودافون كاش؟ والمبلغ؟
async function readReceipt(env, fileId, directB64 = null) {
  try {
    let b64 = directB64;
    if (!b64) {
      const info = await tg(env, "getFile", { file_id: fileId });
      const path = info?.result?.file_path;
      if (!path) return null;
      const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`);
      if (!res.ok) return null;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > 8_000_000) return null;
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      b64 = btoa(bin);
    }
    const expected = String(env.VODAFONE_CASH_NUMBER || "").replace(/\D/g, "");
    const prompt = `اقرا الصورة دي. المطلوب: هل دي صورة إيصال تحويل فودافون كاش (محفظة موبايل) بيوضح إن حد حوّل فلوس؟
رجّع JSON فقط:
{"is_receipt":true|false,"kind":"transfer|invoice|other|unclear","amount":<المبلغ بالأرقام أو 0>,"wallet":"<رقم المحفظة اللي اتحول عليها أو فاضي>","wallet_match":true|false,"sender":"<الراسل أو فاضي>","date":"<التاريخ أو فاضي>","confidence":0.0}
قواعد:
- is_receipt تبقى true بس لو ده إيصال تحويل فعلي (تحويل فلوس لمحفظة). فاتورة شراء أو إيصال دفع متجر أو صورة عادية = false و kind المناسب.
- wallet_match تبقى true بس لو رقم المحفظة اللي في الصورة هو ${expected || "(غير محدد)"} (قارن الأرقام بدون مسافات).
- لو الصورة مش واضحة أو مش قادر تقرا المبلغ: confidence صغيرة و amount 0.
ممنوع أي كلام برّه الـJSON.`;
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
        input: [{ type: "user_input", content: [{ type: "image", data: b64, mime_type: "image/jpeg" }, { type: "text", text: prompt }] }],
        generation_config: { max_output_tokens: 200 },
      }),
    });
    if (!r.ok) return null;
    const data = await r.json();
    let out = "";
    for (const step of data.steps || []) {
      if (step.type !== "model_output") continue;
      for (const c of step.content || []) if (c.type === "text" && c.text) out += c.text;
    }
    const m = out.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    return { isReceipt: !!j.is_receipt, kind: String(j.kind || ""), amount: Number(j.amount || 0), wallet: String(j.wallet || ""), walletMatch: !!j.wallet_match, sender: String(j.sender || ""), date: String(j.date || ""), confidence: Number(j.confidence || 0) };
  } catch { return null; }
}

export async function handleReceiptMessage(env, msg) {
  const chatId = String(msg?.chat?.id || "");
  if (!chatId) return false;
  const waiting = await env.STATE.get(`awaiting:${chatId}`, "json");
  const c = cfg(env);
  const plan = waiting ? planOf(c, waiting.plan) : null;
  // من غير حالة انتظار، الصور والملفات بس هي اللي بتتحسب إيصال — الكلام العادي يروح للرد
  const hasMedia = !!(msg.photo && msg.photo.length) || !!msg.document;
  if (!waiting && !hasMedia) return false;
  if (!waiting) {
    // حتى لو مدوسش «حوّلت»: أي صورة من مستخدم مجاني (والبوابة شغالة) بنحاول نقراها كإيصال
    const ownerId = await ownerOf(env);
    if (chatId === ownerId) return false;
    if (!c.on || (await isPlus(env, chatId))) return false;
  }
  const photo = msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : null;
  const doc = msg.document || null;

  if (!photo && !doc) {
    if (msg.text && !msg.text.startsWith("/")) {
      await send(env, chatId, "لسه مستني صورة الإيصال 📸 ابعتها هنا كسكرين شوت أو صورة، وأنا أبعتها لصاحب البوت على طول.");
      return true;
    }
    return false;
  }

  // ١) رد فوري + رياكشن على رسالة الإيصال نفسها قبل أي حاجة
  await tg(env, "setMessageReaction", {
    chat_id: chatId,
    message_id: msg.message_id,
    reaction: [{ type: "emoji", emoji: "👍" }],
    is_big: false,
  });
  await send(env, chatId, "وصل الإيصال ✅ بقراه دلوقتي وأشوفه، ثانية واحدة.");

  const owner = await ownerOf(env);
  const who = msg.from || {};
  const label = who.username ? `@${who.username}` : (who.first_name || "مستخدم");
  const fileId = photo ? photo.file_id : doc.file_id;

  // ٢) نحاول نقراه ونفعّل تلقائي
  const rec = await readReceipt(env, fileId, photo?.__b64 || doc?.__b64 || null);
  let chosen = waiting ? plan : null;
  if (rec && rec.isReceipt && rec.walletMatch && rec.amount > 0 && rec.confidence >= 0.5) {
    // لو مش محدد باقة، نختار أغلى باقة المبلغ بيغطيها
    if (!chosen) {
      const affordable = c.plans.filter((p) => rec.amount >= p.egp).sort((a, b) => b.egp - a.egp);
      chosen = affordable[0] || null;
    }
    if (chosen && rec.amount >= chosen.egp) {
      const until = await grant(env, chatId, chosen.days, "auto_receipt", { amount: rec.amount, receipt: fileId });
      await env.STATE.delete(`awaiting:${chatId}`);
      await env.STATE.delete(`pending:${chatId}`);
      const rec2 = (await sub(env, chatId)) || {};
      await send(env, chatId, `تم التفعيل ✅ باقة ${chosen.label} (${chosen.days} يوم) لحد ${arDate(until)} — فاضل ${arNum(daysLeft(until))} يوم.\nمفيش حدود على الرسايل، ولو حبيت تجدد في أي وقت قولي «عايز أشترك».`);
      await sput(env, `autolog:${Date.now()}:${chatId}`, JSON.stringify({
        at: Date.now(), chatId, who: label, username: who.username || "", plan: chosen.id, label: chosen.label,
        egp: chosen.egp, amount: rec.amount, until, receipt: fileId,
      }), { expirationTtl: 86400 * 180 });
      if (owner) {
        await send(env, owner, `⚡ تفعيل تلقائي\n${label}${who.username ? ` (@${who.username})` : ""} (id ${chatId})\nباقة ${chosen.label} — ${chosen.egp} جنيه (المبلغ في الإيصال: ${rec.amount})\nلحد ${arDate(until)}.\nلو فيه شك: /revoke ${chatId}`);
      }
      return true;
    }
  }

  // ٣) مش إيصال واضح أو المبلغ أقل → لصاحب البوت بالزراير زي الأول
  if (!owner) return true;
  const planForOwner = chosen || (waiting ? plan : planOf(c, null));
  const caption = `🧾 إيصال محتاج مراجعة\n\n${label} (id ${chatId})\nالباقة: ${planForOwner.label} — ${planForOwner.egp} جنيه (${planForOwner.days} يوم)\n` +
    (rec ? `قراية الإيصال: ${rec.isReceipt ? "إيصال تحويل" : `مش إيصال تحويل (${rec.kind || "غير واضح"})`} — المبلغ: ${rec.amount || "مش واضح"} — رقم المحفظة مطابق؟ ${rec.walletMatch ? "أيوه" : "لأ"} — ثقة ${rec.confidence}\n` : "مش قدرت أقرا الصورة\n") +
    `\nاتأكد من المحفظة الأول، وبعدين وافق:`;
  const kb = {
    inline_keyboard: [[
      { text: `✅ موافقة (${planForOwner.egp} ج)`, callback_data: `ok:${chatId}:${planForOwner.id}` },
      { text: "❌ رفض", callback_data: `no:${chatId}:${planForOwner.id}` },
    ]],
  };
  const res = photo
    ? await tg(env, "sendPhoto", { chat_id: owner, photo: fileId, caption, reply_markup: kb })
    : await tg(env, "sendDocument", { chat_id: owner, document: fileId, caption, reply_markup: kb });

  await sput(env, `pending:${chatId}`, JSON.stringify({
    at: Date.now(), who: label, plan: planForOwner.id, egp: planForOwner.egp, receipt: fileId,
  }), { expirationTtl: 86400 * 7 });
  await env.STATE.delete(`awaiting:${chatId}`);
  if (!res || res.ok === false) {
    await send(env, chatId, "وصلني الإيصال، بس حصلت مشكلة وأنا ببعته لصاحب البوت. جرّب تبعته تاني بعد شوية.");
  }
  return true;
}

async function askOwnerToApprove(env, chatId, who, plan) {
  const owner = await ownerOf(env);
  if (!owner) return;
  const c = cfg(env);
  const p = plan || planOf(c, null);
  const label = who?.username ? `@${who.username}` : (who?.first_name || "مستخدم");
  await send(env, owner, `💰 طلب اشتراك جديد\n\n${label} (id ${chatId})\nالباقة: ${p.label} — ${p.egp} جنيه (${p.days} يوم)\nبيقول حوّل على فودافون كاش ${c.vfNumber || ""}.\n\nاتأكد من المحفظة الأول، وبعدين وافق:`, {
    reply_markup: {
      inline_keyboard: [[
        { text: `✅ موافقة (${p.egp} ج)`, callback_data: `ok:${chatId}:${p.id}` },
        { text: "❌ رفض", callback_data: `no:${chatId}:${p.id}` },
      ]],
    },
  });
  await sput(env, `pending:${chatId}`, JSON.stringify({ at: Date.now(), who: label, plan: p.id, egp: p.egp }), { expirationTtl: 86400 * 7 });
}

async function starsInvoice(env, chatId) {
  const c = cfg(env);
  if (!c.starsEnabled) {
    await send(env, chatId, "الدفع بستارز مش متاح دلوقتي. استخدم فودافون كاش.");
    return;
  }
  const payload = `sub:${c.days}:${chatId}:${Date.now()}`;
  const out = await tg(env, "sendInvoice", {
    chat_id: chatId,
    title: `النسر+ — ${c.days} يوم`,
    description: `${c.plusDaily} رسالة في اليوم + فويس ${c.plusVoiceDaily} مرة + ردود أطول.`,
    payload,
    provider_token: "",
    currency: "XTR",
    prices: [{ label: `اشتراك ${c.days} يوم`, amount: c.priceStars }],
  });
  if (!out?.ok) {
    await send(env, chatId, "مش قادر أطلع فاتورة ستارز دلوقتي. جرّب فودافون كاش أو كلّمني بعد شوية.");
  }
}

// ---------------------------------------------------------------- updates

/**
 * بيتعامل مع التحديثات الخاصة بالدفع. بيرجع true لو التحديث اتعالج هنا
 * (يعني مش لازم يروح للمحادثة العادية).
 */
export async function handleUpdate(env, update) {
  const c = cfg(env);

  // 1) تأكيد الدفع قبل الخصم (تليجرام لازم ياخد رد في 10 ثواني)
  if (update.pre_checkout_query) {
    const q = update.pre_checkout_query;
    const ok = c.starsEnabled && String(q.invoice_payload || "").startsWith("sub:") && q.currency === "XTR";
    await tg(env, "answerPreCheckoutQuery", {
      pre_checkout_query_id: q.id,
      ok,
      error_message: ok ? undefined : "الفاتورة دي مش بتاعت اشتراك النسر+.",
    });
    return true;
  }

  // 2) الدفع تم
  const sp = update.message?.successful_payment;
  if (sp) {
    const chatId = String(update.message.chat.id);
    const chargeId = sp.telegram_payment_charge_id || "";
    const seen = chargeId ? await env.STATE.get(`pay:${chargeId}`) : null;
    if (!seen) {
      const days = Number(String(sp.invoice_payload || "").split(":")[1]) || c.days;
      const until = await grant(env, chatId, days, "stars", { charge_id: chargeId, stars: sp.total_amount });
      if (chargeId) await sput(env, `pay:${chargeId}`, "1");
      await send(env, chatId, `تم الدفع ✅ النسر+ اتفعّل لحد ${arDate(until)}. استمتع.`);
      const owner = await ownerOf(env);
      if (owner) {
        await send(env, owner, `⭐ اشتراك مدفوع بستارز: ${sp.total_amount} ⭐ من ${chatId} لحد ${arDate(until)}.`);
      }
    }
    return true;
  }

  // 3) الأزرار
  if (update.callback_query) {
    const cb = update.callback_query;
    const data = String(cb.data || "");
    const fromId = String(cb.from?.id || "");
    const owner = await ownerOf(env);
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });

    if (data === "pay:vf") { await startVodafone(env, fromId, planOf(c, null), cb.from); return true; }
    if (data === "pay:sent" || data.startsWith("sent:")) {
      const plan = planOf(c, data.split(":")[1]);
      await setAwaiting(env, fromId, plan);
      await send(env, fromId, `تمام، باقة ${plan.label} (${plan.egp} جنيه) 👌\n\nابعتلي صورة إيصال التحويل (سكرين شوت) وأنا أبعته لصاحب البوت يراجعه.`);
      return true;
    }
    if (data === "pay:stars") { await starsInvoice(env, fromId); return true; }

    if (data.startsWith("ok:") || data.startsWith("no:")) {
      if (fromId !== owner) { await send(env, fromId, "الزرار ده لصاحب البوت بس."); return true; }
      const parts = data.split(":");
      const target = parts[1];
      const plan = planOf(c, parts[2]);
      if (data.startsWith("ok:")) {
        const until = await grant(env, target, plan.days, "vodafone", { plan_id: plan.id, egp: plan.egp });
        await env.STATE.delete(`pending:${target}`);
        await send(env, target, activationText(until, plan.label));
        await send(env, owner, `اتفعّل: ${target} — باقة ${plan.label} (${plan.egp} ج) لحد ${arDate(until)}.`);
      } else {
        await env.STATE.delete(`pending:${target}`);
        await send(env, target, "الطلب اتقفل. لو حوّلت فعلاً كلّم صاحب البوت.");
      }
      return true;
    }
    return true;
  }

  return false;
}

/**
 * بوابة الدخول والأوامر. بترجع {allowed, plan, maxOut} أو {allowed:false}
 * لو المستخدم مش مسموح له (والبوابة مقفولة = صاحب البوت بس زي الأول).
 */
export async function checkAccess(env, msg) {
  const chatId = String(msg?.chat?.id || "");
  const text = (msg.text || "").trim();
  const owner = await ownerOf(env);
  const c = cfg(env);
  const isOwner = chatId === owner;

  if (text.startsWith("/whoami")) {
    await send(env, chatId, `chat_id بتاعك: ${chatId}\nصاحب البوت: ${chatId === owner ? "أيوه" : "لأ"}`);
    return { allowed: false, handled: true };
  }
  if (text.startsWith("/terms")) { await send(env, chatId, TERMS(c)); return { allowed: false, handled: true }; }
  if (text.startsWith("/support")) { await send(env, chatId, SUPPORT(c)); return { allowed: false, handled: true }; }
  if (text.startsWith("/subscribe")) { await cmdSubscribe(env, chatId, msg.from); return { allowed: false, handled: true }; }
  if (text.startsWith("/mystatus")) { await cmdStatus(env, chatId); return { allowed: false, handled: true }; }
  if (text.startsWith("/plans")) { await cmdSubscribe(env, chatId, msg.from); return { allowed: false, handled: true }; }

  if (isOwner) {
    if (text.startsWith("/grant") || text.startsWith("/revoke")) {
      const parts = text.split(/\s+/);
      const target = (parts[1] || "").replace(/[^\d-]/g, "");
      if (!target) { await send(env, chatId, "استخدم: /grant <chat_id> [أيام]  أو  /revoke <chat_id>"); return { allowed: false, handled: true }; }
      if (text.startsWith("/grant")) {
        const days = Number(parts[2]) || c.days;
        const until = await grant(env, target, days, "manual");
        await send(env, chatId, `اتفعّل ${target} لحد ${arDate(until)}.`);
        await send(env, target, activationText(until));
      } else {
        await revoke(env, target);
        await send(env, chatId, `اتقفل اشتراك ${target}.`);
      }
      return { allowed: false, handled: true };
    }
  }

  if (!c.on) {
    // البوابة مقفولة: نفس سلوك البوت القديم بالحرف — صاحب البوت بس.
    if (!isOwner) {
      await send(env, chatId, "البوت ده خاص. مش مسموح لك تستخدمه.");
      return { allowed: false };
    }
    return { allowed: true, plan: "plus", maxOut: 0 };
  }

  const lim = await limits(env, chatId);
  return { allowed: true, plan: lim.plan, maxOut: lim.maxOut };
}

export async function listSubs(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.STATE.list({ prefix: "sub:", cursor });
    for (const k of page.keys) {
      const rec = (await env.STATE.get(k.name, "json")) || null;
      if (rec && rec.until) out.push({ chatId: k.name.slice(4), until: rec.until });
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

/** يتشغل من cron: تذكير قبل ٣ أيام، ورسالة لما ينتهي. */
export async function dailyCheck(env) {
  const subs = await listSubs(env);
  const sent = [];
  for (const { chatId, until } of subs) {
    const left = daysLeft(until);
    if (until < Date.now()) {
      const flag = `expired:${chatId}:${until}`;
      if (!(await env.STATE.get(flag))) {
        await send(env, chatId, expiryText());
        await sput(env, flag, "1", { expirationTtl: 86400 * 30 });
        sent.push(`${chatId}:expired`);
      }
      continue;
    }
    if (left <= 3) {
      const flag = `remind:${chatId}:${until}`;
      if (!(await env.STATE.get(flag))) {
        await send(env, chatId, reminderText(until));
        await sput(env, flag, "1", { expirationTtl: 86400 * 30 });
        sent.push(`${chatId}:remind`);
      }
    }
  }
  return sent;
}

export const billing = { cfg, flags, handleUpdate, checkAccess, consume, status, grant, revoke, sub, isPlus, limits,
  handleReceiptMessage, setAwaiting, dailyCheck, listSubs, activationText, expiryText, reminderText, daysLeft };
export default billing;
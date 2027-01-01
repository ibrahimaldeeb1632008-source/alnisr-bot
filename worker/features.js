// ميزات إضافية: تذكيرات، ملاحظات، مواقيت الصلاة، زكاة، آية يومية، «كمّل»
// كل الدوال هنا بتستخدم KV المخزن في env.STATE

async function sput(env, k, v, o) {
  // الأول الـDurable Object (KV عليه حصة كتابة ١٠٠٠/يوم)، وبعدين KV كنسخة احتياطية
  try { const r = await docStore(env, k, () => v); if (r && r.ok) return; } catch (e) {}
  try { await env.STATE.put(k, v, o); } catch (e) {}
}
async function sgetF(env, k) {
  try { const r = await docStore(env, k, () => undefined); if (r && r.ok && r.val !== null && r.val !== undefined) return r.val; } catch (e) {}
  try { return await env.STATE.get(k); } catch (e) { return null; }
}

// تخزين الميزات (تذكيرات/ملاحظات/أذكار/عادات) في Durable Object — مش KV
let DOCH = null;
export function setDocHelpers(get, patch) { DOCH = { get, patch }; }

const IDX_ID = "IDX";

async function idxRead(env) {
  if (!DOCH) return null;
  try { const d = (await DOCH.get(env, IDX_ID)) || {}; return d.fstore || {}; } catch (e) { return null; }
}
async function idxWrite(env, store) {
  if (!DOCH) return false;
  try {
    await DOCH.patch(env, IDX_ID, { fstore: store });
    const back = await idxRead(env);
    return !!back;
  } catch (e) { return false; }
}

async function docStore(env, key, mutate) {
  const store = await idxRead(env);
  if (store) {
    const out = mutate(key in store ? store[key] : null);
    if (out === undefined) return { ok: true, val: store[key] ?? null };
    store[key] = out;
    const ok = await idxWrite(env, store);
    return { ok, val: out };
  }
  // لو الـDO مش متاح (نداء قديم) نرجع لـKV
  try {
    const cur = await env.STATE.get(key, "json");
    const out = mutate(cur);
    if (out === undefined) return { ok: true, val: cur };
    await env.STATE.put(key, JSON.stringify(out));
    const back = await env.STATE.get(key, "json");
    return { ok: JSON.stringify(back) === JSON.stringify(out), val: out };
  } catch (e) { return { ok: false, val: null }; }
}

export async function sentLog(env, chatId) {
  const store = (await idxRead(env)) || {};
  return Array.isArray(store[`sentlog:${chatId}`]) ? store[`sentlog:${chatId}`] : [];
}

async function docGetVal(env, key) {
  const r = await docStore(env, key, () => undefined);
  return r.ok ? r.val : null;
}
async function docDelVal(env, key) {
  const store = await idxRead(env);
  if (!store) { try { await env.STATE.delete(key); } catch (e) {} return true; }
  delete store[key];
  return await idxWrite(env, store);
}

async function docSetVal(env, key, val) {
  const r = await docStore(env, key, () => val);
  return r.ok;
}

const TZ = "Africa/Cairo";

export function cairoParts(ts = Date.now()) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, weekday: "short",
  });
  const o = {};
  for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, wd: o.weekday };
}

export function cairoDayStr(ts = Date.now()) {
  const p = cairoParts(ts);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

function fmtCairo(ts) {
  const p = cairoParts(ts);
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const ap = p.h < 12 ? "الصبح" : p.h < 16 ? "الظهر" : p.h < 19 ? "العصر" : "بالليل";
  return `${p.d}/${p.mo} الساعة ${h12}:${String(p.mi).padStart(2, "0")} ${ap}`;
}

// القاهرة: UTC+2 دايمًا (مصر رجعت للتوقيت الصيفي سنة ٢٠٢٣، فبنحسبها بالتوقيت المحلي عبر Intl)
function cairoOffsetHours(ts) {
  const p = cairoParts(ts);
  const utc = new Date(ts);
  const localAsUTC = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((localAsUTC - Math.floor(ts / 1000) * 1000) / 3600000 * 100) / 100;
}

const WD = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

/** يفهم: بكرة ٧ الصبح / بعد ساعة / بعد ٣٠ دقيقة / الجمعة الصبح / الساعة ٥ العصر / ٩ بالليل */
export function parseWhen(text, now = Date.now()) {
  const t = String(text || "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).toLowerCase();
  let base = now;
  let dayShift = 0;

  if (/بعد\s*(\d+)?\s*(دقيقة|دقايق|دقيقتين)/.test(t)) {
    const m = t.match(/بعد\s*(\d+)?\s*(دقيقة|دقايق|دقيقتين)/);
    const n = m[1] ? +m[1] : 2;
    return now + n * 60000;
  }
  if (/بعد\s*(\d+)?\s*(ساعة|ساعه|ساعات|ساعتين)/.test(t)) {
    const m = t.match(/بعد\s*(\d+)?\s*(ساعة|ساعه|ساعات|ساعتين)/);
    const n = m[1] ? +m[1] : 2;
    return now + n * 3600000;
  }
  if (/بعد\s*نص\s*ساعة/.test(t)) return now + 30 * 60000;
  if (/بكرة|بكره/.test(t)) dayShift = 1;
  if (/بعد\s*بكرة|بعد\s*بكره/.test(t)) dayShift = 2;

  const days = { "السبت": "saturday", "الاحد": "sunday", "الأحد": "sunday", "الاتنين": "monday", "الاثنين": "monday", "الثلاث": "tuesday", "الاربع": "wednesday", "الأربع": "wednesday", "الخميس": "thursday", "الجمعة": "friday", "الجمعه": "friday" };
  let targetWd = null;
  for (const k of Object.keys(days)) if (t.includes(k)) { targetWd = WD[days[k]]; break; }

  const hourMatch = t.match(/(?:الساعة|الساعه|\b)\s*(\d{1,2})(?::(\d{2}))?\s*(الصبح|صباحا|ص|الظهر|الضهر|العصر|المغرب|بالليل|الليل|مساء|م)?/);
  let hh = null, mm = 0;
  if (hourMatch && hourMatch[1]) {
    hh = +hourMatch[1]; mm = hourMatch[2] ? +hourMatch[2] : 0;
    const ap = hourMatch[3] || "";
    if (/(العصر|الضهر|الظهر)/.test(ap) && hh < 12) hh += 12;
    else if (/المغرب/.test(ap) && hh < 12) hh += 12;
    else if (/(بالليل|الليل|مساء)/.test(ap) && hh < 12) hh += 12;
    else if (/الصبح|صباحا|ص/.test(ap) && hh === 12) hh = 0;
    else if (hh <= 7 && !ap) hh += 12; // «فكرني ٧» غالبًا بالليل لو الساعة الحالية بعد الضهر
  }
  if (hh === null && targetWd === null) return null;

  const p = cairoParts(now);
  let dayOffset = dayShift;
  if (targetWd !== null) {
    const cur = WD[{ Sun: "sunday", Mon: "monday", Tue: "tuesday", Wed: "wednesday", Thu: "thursday", Fri: "friday", Sat: "saturday" }[p.wd]];
    let diff = (targetWd - cur + 7) % 7;
    if (diff === 0) diff = 7;
    dayOffset = diff;
  }
  const hour = hh === null ? 9 : hh;
  // بنبني الوقت المحلي للقاهرة ثم نحوّله لـUTC
  const guessUTC = Date.UTC(p.y, p.mo - 1, p.d + dayOffset, hour, mm) - cairoOffsetGuess(now) * 3600000;
  return guessUTC;
}

function cairoOffsetGuess(now) {
  // الفرق بين التوقيت المحلي للقاهرة وUTC في اللحظة دي
  const p = cairoParts(now);
  const asUTC = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUTC - (Math.floor(now / 1000) * 1000)) / 3600000);
}

// ---------------------------------------------------------------- تذكيرات
export async function addReminder(env, chatId, whenTs, what) {
  const key = `rem:${chatId}`;
  const rec = { at: whenTs, what: String(what || "").slice(0, 300), id: Math.random().toString(36).slice(2, 8) };
  const res = await docStore(env, key, (cur) => (Array.isArray(cur) ? cur : []).concat([rec]).slice(-50));
  return { ...rec, saved: res.ok };
}

export async function listReminders(env, chatId) {
  return (await docGetVal(env, `rem:${chatId}`)) || [];
}

export async function dueReminders(env, now = Date.now()) {
  const out = [];
  const store = (await idxRead(env)) || {};
  let changed = false;
  for (const key of Object.keys(store)) {
    if (!key.startsWith("rem:")) continue;
    const list = Array.isArray(store[key]) ? store[key] : [];
    const due = list.filter((r) => r && r.at <= now + 30000);
    if (!due.length) continue;
    store[key] = list.filter((r) => r && r.at > now + 30000);
    changed = true;
    for (const r of due) out.push({ chatId: key.slice(4), ...r });
  }
  if (changed) await idxWrite(env, store);
  return out;
}

// ---------------------------------------------------------------- ملاحظات
export async function addNote(env, chatId, text) {
  const key = `notes:${chatId}`;
  const list = (await docGetVal(env, key)) || [];
  const raw = String(text);
  const tags = [...raw.matchAll(/#([\p{L}\p{N}_]{1,20})/gu)].map((m) => m[1]);
  const body = raw.replace(/#[\p{L}\p{N}_]{1,20}/gu, "").replace(/\s+/g, " ").trim();
  list.push({ t: body.slice(0, 500), tags, at: Date.now() });
  await docSetVal(env, key, list.slice(-200));
  return { n: list.length, tags };
}

export async function getNotes(env, chatId) {
  return (await docGetVal(env, `notes:${chatId}`)) || [];
}

export async function clearNotes(env, chatId) {
  await env.STATE.delete(`notes:${chatId}`);
}

// ---------------------------------------------------------------- مدن ومواقيت الصلاة
const CITIES = {
  "القاهرة": [30.0444, 31.2357], "الجيزة": [30.0131, 31.2089], "الإسكندرية": [31.2001, 29.9187],
  "اسكندرية": [31.2001, 29.9187], "المنصورة": [31.0409, 31.3785], "طنطا": [30.7865, 31.0004],
  "الزقازيق": [30.5877, 31.502], "بنها": [30.4667, 31.1833], "دمياط": [31.4165, 31.8133],
  "بورسعيد": [31.2653, 32.3019], "السويس": [29.9668, 32.5498], "الإسماعيلية": [30.5965, 32.2715],
  "الفيوم": [29.3084, 30.8428], "بني سويف": [29.0661, 31.0994], "المنيا": [28.1099, 30.7503],
  "أسيوط": [27.1809, 31.1837], "سوهاج": [26.5591, 31.6957], "قنا": [26.1551, 32.716],
  "الأقصر": [25.6872, 32.6396], "أسوان": [24.0889, 32.8998], "الغردقة": [27.2579, 33.8116],
  "شرم الشيخ": [27.9158, 34.3299], "مرسى مطروح": [31.3543, 27.2373], "دمنهور": [31.0341, 30.4682],
  "كفر الشيخ": [31.1107, 30.9388], "العريش": [31.1316, 33.7984], "الإسماعيلية ": [30.5965, 32.2715],
};

export function findCity(name) {
  const n = String(name || "").replace(/[أإآ]/g, "ا").replace(/\s+/g, " ").trim();
  for (const k of Object.keys(CITIES)) {
    const kk = k.replace(/[أإآ]/g, "ا").trim();
    if (n.includes(kk) || kk.includes(n)) return { name: k.trim(), coords: CITIES[k] };
  }
  return null;
}

function deg2rad(d) { return (d * Math.PI) / 180; }
function rad2deg(r) { return (r * 180) / Math.PI; }

function sunPosition(jd) {
  const D = jd - 2451545.0;
  const g = (357.529 + 0.98560028 * D) % 360;
  const q = (280.459 + 0.98564736 * D) % 360;
  const L = (q + 1.915 * Math.sin(deg2rad(g)) + 0.02 * Math.sin(deg2rad(2 * g))) % 360;
  const e = 23.439 - 0.00000036 * D;
  const RA = rad2deg(Math.atan2(Math.cos(deg2rad(e)) * Math.sin(deg2rad(L)), Math.cos(deg2rad(L)))) / 15;
  const decl = rad2deg(Math.asin(Math.sin(deg2rad(e)) * Math.sin(deg2rad(L))));
  return { decl, RA: (RA + 24) % 24, eqTime: q / 15 - RA };
}

/** مواقيت الصلاة (طريقة الهيئة المصرية العامة للمساحة: الفجر 19.5، العشاء 17.5) */
export function prayerTimes(lat, lon, date = new Date()) {
  const p = cairoParts(date.getTime());
  const jd = Math.floor(Date.UTC(p.y, p.mo - 1, p.d) / 86400000) + 2440587.5;
  const { decl, eqTime } = sunPosition(jd + 0.5);
  const noonUTCmin = 720 - 4 * lon - eqTime * 60;
  const tz = cairoOffsetGuess(date.getTime());
  const noonLocal = noonUTCmin + tz * 60;

  const T = (angle, before = true) => {
    const cosH = (Math.sin(deg2rad(-angle)) - Math.sin(deg2rad(lat)) * Math.sin(deg2rad(decl)))
      / (Math.cos(deg2rad(lat)) * Math.cos(deg2rad(decl)));
    if (cosH > 1 || cosH < -1) return null;
    const H = rad2deg(Math.acos(cosH)) / 15;
    return before ? noonLocal - H * 60 : noonLocal + H * 60;
  };

  const fajr = T(19.5, true);
  const sunrise = T(0.833, true);
  const maghrib = T(0.833, false);
  const isha = T(17.5, false);
  const asr = (() => {
    const A = rad2deg(Math.atan(1 / (1 + Math.tan(deg2rad(Math.abs(lat - decl))))));
    const cosH = (Math.sin(deg2rad(A)) - Math.sin(deg2rad(lat)) * Math.sin(deg2rad(decl)))
      / (Math.cos(deg2rad(lat)) * Math.cos(deg2rad(decl)));
    if (cosH > 1 || cosH < -1) return null;
    return noonLocal + (rad2deg(Math.acos(cosH)) / 15) * 60;
  })();

  const toHM = (mins) => {
    if (mins === null || !isFinite(mins)) return "—";
    const m = ((mins % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60), mm = Math.round(m % 60);
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(mm).padStart(2, "0")} ${h < 12 ? "ص" : "م"}`;
  };
  return {
    الفجر: toHM(fajr), الشروق: toHM(sunrise), الظهر: toHM(noonLocal + 2),
    العصر: toHM(asr), المغرب: toHM(maghrib), العشاء: toHM(isha),
  };
}

// ---------------------------------------------------------------- آية يومية
export const DAILY_VERSES = [
  "2:286", "94:5", "3:139", "2:152", "65:3", "13:28", "39:53", "40:60",
  "2:216", "8:46", "16:97", "29:69", "3:200", "57:4", "2:255", "17:80",
];

export async function fetchAyah(ref) {
  const r = await fetch(`https://api.alquran.cloud/v1/ayah/${ref}/ar.alafasy`);
  if (!r.ok) throw new Error(`quran ${r.status}`);
  const d = await r.json();
  const a = d?.data;
  if (!a) throw new Error("quran: empty");
  return { text: a.text, surah: a.surah?.name, number: a.numberInSurah, surahNumber: a.surah?.number };
}

// ---------------------------------------------------------------- الراوتر
const REM_RE = /^\s*(?:فكرني|فكرنى|ذكرني|ذكرنى)\s*(.*)$/i;
const NOTES_ADD_RE = /^\s*احفظ\s*(?:ده|دي|دا)?\s*:?\s*(.{2,})$/i;
const NOTES_GET_RE = /^\s*(?:هات\s*)?(?:ملاحظاتي|الملاحظات|ملاحظاتى)\s*[؟!.]*\s*$/i;
const NOTES_CLR_RE = /^\s*(?:امسح|مسح)\s*(?:كل\s*)?(?:ملاحظاتي|الملاحظات)\s*$/i;
const PRAY_RE = /(مواقيت\s*الصلاة|ميعاد\s*الصلاة|وقت\s*الصلاة|مواعيد\s*الصلاة|الصلاة\s*امتى|امتى\s*الصلاة)/i;
const ZAKAT_RE = /(زكاة|زكاه)/i;
const AYAH_TOGGLE_RE = /^\s*(آية\s*يومية|اية\s*يومية|الآية\s*اليومية|الايه\s*اليوميه|اشترك\s*في\s*الآية|وقف\s*الآية)\s*[؟!.]*\s*$/i;

export async function handleFeature(env, { chatId, text, kv, send }) {
  const t = String(text || "").trim();
  if (!t) return false;

  // المنيو
  if (MENU_RE.test(t)) { await send(menuText()); return true; }

  // تذكير
  const rm = t.match(REM_RE);
  if (rm) {
    const rest = rm[1].trim();
    const when = parseWhen(rest);
    if (!when) {
      await send("قولي إمتى بالظبط: «فكرني بكرة ٧ الصبح أذاكر» أو «فكرني بعد ساعة أتصل ببابا».");
      return true;
    }
    const what = rest
      .replace(/بكرة|بكره|بعد\s*بكرة|بعد\s*بكره|النهاردة|النهارده/g, " ")
      .replace(/(?:الساعة|الساعه)?\s*\d{1,2}(?::\d{2})?\s*(?:الصبح|صباحا|الظهر|الضهر|العصر|المغرب|بالليل|الليل|مساء)?/g, " ")
      .replace(/بعد\s*\d*\s*(?:دقيقة|دقايق|دقيقتين|ساعة|ساعه|ساعات|ساعتين|نص\s*ساعة)/g, " ")
      .replace(/(?:يوم\s*)?(?:السبت|الاحد|الأحد|الاتنين|الاثنين|الثلاث|الاربع|الأربع|الخميس|الجمعة|الجمعه)/g, " ")
      .replace(/^(?:إن|ان)\s*الله\s*شاء|^(?:عايز|عاوز)\s*/g, " ")
      .replace(/\s+/g, " ").trim();
    const what2 = what || "تذكير";
    const savedRem = await addReminder(env, chatId, when, what2);
    if (!savedRem || !savedRem.saved) {
      await send("مش قادر أسجل التذكير دلوقتي (مشكلة في التخزين). جرّب تاني بعد شوية.");
      return true;
    }
    const soon = when - Date.now() < 5 * 60000;
    await send(`تمام، هفكرك: ${what2} — ${fmtCairo(when)}.`
      + (soon ? "\n(التذكيرات القصيرة بتيجي في أقرب دقيقة ممكنة، أو أول ما تبعتلي أي رسالة.)" : ""));
    return true;
  }

  // ملاحظات
  const na = t.match(NOTES_ADD_RE);
  if (na && !/^(ده|دي|دا)$/.test(na[1])) {
    const r = await addNote(env, chatId, na[1]);
    await send(`اتحفظت ✅ عندك ${r.n} ملاحظة${r.tags.length ? ` (بوسوم: ${r.tags.map((x) => "#" + x).join(" ")})` : ""}. قول «ملاحظاتي» لما تحب تشوفهم.`);
    return true;
  }
  // فلترة الملاحظات بوسم
  const ntag = t.match(/^\s*(?:ملاحظاتي|الملاحظات)\s*(?:بوسم|تاج|#)\s*#?([\p{L}\p{N}_]{1,20})\s*[؟!.،]*$/u);
  if (ntag) {
    const list = (await docGetVal(env, `notes:${chatId}`)) || [];
    const hit = list.filter((x) => (x.tags || []).includes(ntag[1]));
    await send(hit.length
      ? `ملاحظاتك بوسم #${ntag[1]} (${hit.length}):\n` + hit.map((x, i) => `${i + 1}. ${x.t}`).join("\n")
      : `مفيش ملاحظات بوسم #${ntag[1]}.`);
    return true;
  }
  if (NOTES_GET_RE.test(t)) {
    const list = await getNotes(env, chatId);
    if (!list.length) { await send("مفيش ملاحظات محفوظة لسه. قول «احفظ ده …» وأنا هحفظها."); return true; }
    const body = list.slice(-30).map((n, i) => `${i + 1}. ${n.t}`).join("\n");
    await send(`ملاحظاتك (${list.length}):\n${body}`);
    return true;
  }
  if (NOTES_CLR_RE.test(t)) {
    await clearNotes(env, chatId);
    await send("مسحت كل الملاحظات.");
    return true;
  }

  // مواقيت الصلاة
  if (PRAY_RE.test(t)) {
    let city = await kv.get(`city:${chatId}`);
    const inline = findCity(t);
    if (inline) { city = inline.name; await sput(env, `city:${chatId}`, city); }
    const c = city ? findCity(city) : null;
    if (!c) {
      await sput(env, `askcity:${chatId}`, "1");
      await send("إنت في أنهي مدينة؟ قولي مرة واحدة وأنا هحفظها.");
      return true;
    }
    const pt = prayerTimes(c.coords[0], c.coords[1]);
    await send(`مواقيت الصلاة النهاردة في ${c.name}:\n` + Object.entries(pt).map(([k, v]) => `${k}: ${v}`).join("\n"));
    return true;
  }
  if ((await kv.get(`askcity:${chatId}`)) && t.split(/\s+/).length <= 4) {
    const c = findCity(t);
    if (c) {
      await kv.delete(`askcity:${chatId}`);
      await sput(env, `city:${chatId}`, c.name);
      const pt = prayerTimes(c.coords[0], c.coords[1]);
      await send(`تمام، حفظت إنك في ${c.name}.\n` + Object.entries(pt).map(([k, v]) => `${k}: ${v}`).join("\n"));
      return true;
    }
  }

  // زكاة
  if (ZAKAT_RE.test(t) && !/(ذهب|فضة|فضه|جرام)/.test(t)) {
    const num = (t.match(/(\d[\d,.]{2,})/) || [])[1];
    if (!num) {
      await send("حاسبة الزكاة: ابعت المبلغ اللي عدى عليه سنة (أو اللي معاك) وأنا أحسب ٢.٥٪.\nمثال: «زكاة 50000»");
      return true;
    }
    const amount = Number(num.replace(/,/g, ""));
    const z = amount * 0.025;
    await send(`زكاة ${amount.toLocaleString("en-US")} جنيه = ${z.toLocaleString("en-US", { maximumFractionDigits: 2 })} جنيه (٢.٥٪).\nلو المبلغ ده أقل من النصاب (قيمة ٥٩٥ جرام فضة أو ٨٥ جرام دهب) فمفيش زكاة عليه.`);
    return true;
  }

  // تحويل عملات
  const fxm = t.match(/(\d+(?:[.,]\d+)?)\s*(دولار|يورو|ريال|درهم|جنيه|استرليني|إسترليني|ليرة|دينار|ين|فرنك)/);
  if (fxm && /(حوّل|حول|بكام|يساوي|كام)/i.test(t)) {
    const amount = parseFloat(fxm[1].replace(",", "."));
    const fromName = fxm[2];
    const rest = t.slice(t.indexOf(fromName) + fromName.length);
    const toName = (rest.match(/(دولار|يورو|ريال|درهم|جنيه|استرليني|إسترليني|ليرة|دينار|ين|فرنك)/) || [])[1]
      || (fromName === "جنيه" ? "دولار" : "جنيه");
    try { await send(await fxConvert(env, amount, fromName, toName)); } catch (e) { await send("مش قادر أجيب سعر الصرف دلوقتي."); }
    return true;
  }

  // حاسبة مدة بين تاريخين
  const two = [...t.matchAll(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})/g)];
  if (two.length >= 2 && /(مدة|بين|من|لحد|إلى|الي)/.test(t)) {
    const mk = (m) => new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
    const d1 = mk(two[0]), d2 = mk(two[1]);
    const days = durationBetween(d1, d2);
    await send(`المدة بين ${two[0][0]}/${two[0][1]}/${two[0][2]} و${two[1][0]}/${two[1][1]}/${two[1][2]} = ${days} يوم (${Math.round(days / 7 * 10) / 10} أسبوع، ${Math.round(days / 30.44 * 10) / 10} شهر).`);
    return true;
  }

  // عدّاد كلمات/حروف
  if (/^\s*(عدّاد|عداد)\s*(الكلمات|الحروف|كلمات|حروف)\s*[:\-]?\s*([\s\S]+)$/i.test(t) || /^\s*عدّ الكلمات\s*[:\-]?\s*([\s\S]+)$/i.test(t)) {
    const body = t.replace(/^\s*(عدّاد|عداد)\s*(الكلمات|الحروف|كلمات|حروف)\s*[:\-]?\s*/i, "").replace(/^\s*عدّ الكلمات\s*[:\-]?\s*/i, "");
    const c = countText(body);
    await send(`الكلمات: ${c.words}\nالحروف (بدون مسافات): ${c.chars}\nالحروف (بالمسافات): ${c.charsWithSpaces}\nالسطور: ${c.lines}`);
    return true;
  }

  // حاسبة عمر/تاريخ
  const agem = t.match(/(?:عمري|عمر|حاسبة\s*عمر|من\s*تاريخ|بقالي)[^\d]{0,12}(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{4})/i);
  if (agem) {
    const a = ageOrDate(agem[1]);
    if (a) { await send(`${a.date} (${a.weekday})\nبقاله ${a.years} سنة و${a.months} شهر و${a.days % 30} يوم تقريبًا (${a.days} يوم).`); return true; }
  }

  // تحويل وحدات
  if (/(حوّل|حول|تحويل|كام يساوي|يساوي كام)/i.test(t) && /(كيلو|كجم|كم|كيلومتر|ميل|باوند|رطل|متر|سم|جرام|لتر|جالون|فهرنهايت|مئوية)/i.test(t)) {
    const conv = convertUnits(t);
    if (conv) { await send(conv); return true; }
  }

  // تسميع قرآن / حديث
  if (await answerHifz(env, chatId, t, send)) return true;
  if (await answerHadithQuiz(env, chatId, t, send)) return true;
  if (/^\s*(?:اختبرني|سمّعني|سمعني|تسميع)\s*(?:في\s*|فى\s*)?(?:حديث|الحديث|حديث شريف)\s*[؟!.،]*\s*$/i.test(t)) return await startHadithQuiz(env, chatId, send);
  const hfz = t.match(/^\s*(?:اختبرني|سمّعني|سمعني|تسميع)\s*(?:في|فى)?\s*(?:سورة|سوره)?\s*([^\n]{2,30})$/i);
  if (hfz && !/(حديث|الكلمات|كلمات)/.test(hfz[1])) return await startHifz(env, chatId, hfz[1].trim(), send);

  // ورد يومي
  if (/^\s*(وردي|الورد|ورد النهاردة|وردي النهاردة)\s*[؟!.،]*\s*$/i.test(t)) return await wirdStatus(env, chatId, send);
  if (/^\s*(خلصت الورد|خلصت وردي|خلصت)\s*[؟!.،]*\s*$/i.test(t)) return await wirdDone(env, chatId, send);

  // لغات
  const lm = t.match(/(?:عايز|عاوز|أتعلم|اتعلم|هتعلم)\s*(?:أتعلم|اتعلم)?\s*(انجليزي|إنجليزي|english|فرنساوي|فرنسي|ألماني|تركي|اسباني|إسباني)/i);
  if (lm) {
    const name = LANGS[lm[1].toLowerCase()] || LANGS[lm[1]] || "الإنجليزية";
    const st = (await docGetVal(env, `lang:${chatId}`)) || {};
    await docSetVal(env, `lang:${chatId}`, { ...st, name, level: st.level || "مبتدئ" });
    await send(`تمام، هعلمك ${name}. هبعتلك ٥ كلمات كل يوم بمعناها ونطقها، وأختبرك فيهم.\n\nقول «كلمات النهاردة» عشان نبدأ.`);
    return true;
  }
  if (/^\s*(كلمات النهاردة|درس النهاردة|درس اللغة)\s*[؟!.،]*\s*$/i.test(t)) return await langLesson(env, chatId, send);

  // لغات: اختبار الكلمات
  if (await answerLevel(env, chatId, t, send)) return true;
  if (await answerWordQuiz(env, chatId, t, send)) return true;
  if (/^\s*(اختبرني في الكلمات|اختبرني في كلمات النهاردة|اختبر الكلمات)\s*[؟!.،]*\s*$/i.test(t)) return await startWordQuiz(env, chatId, send);

  // عادة يومية
  if (await habitAction(env, chatId, t, send)) return true;

  // عرض التذكيرات المتكررة
  if (/^\s*(تذكيراتي|التذكيرات|تذكيراتى|قائمة التذكيرات)\s*[؟!.،]*\s*$/i.test(t)) {
    const rr = (await docGetVal(env, `rrem:${chatId}`)) || [];
    const names = ["الأحد", "الاتنين", "الثلاث", "الأربع", "الخميس", "الجمعة", "السبت"];
    if (!rr.length) { await send("مفيش تذكيرات متكررة متسجلة. قول مثلًا: «كل جمعة الساعة ٥ العصر فكرني أراجع الأسبوع»."); return true; }
    await send("التذكيرات المتكررة:\n" + rr.map((r) => `• كل ${names[r.wd]} الساعة ${r.hour}:00 — ${r.what}`).join("\n"));
    return true;
  }

  // أذكار بعد الصلاة
  if (/^\s*(?:أذكار|اذكار)\s*(?:بعد\s*الصلاة|بعد\s*الصلاه)\s*[؟!.،]*\s*$/i.test(t)) {
    await send("أذكار بعد الصلاة:\n\n" + AFTER_SALAH.map((x, i) => `${i + 1}. ${x}`).join("\n\n"));
    return true;
  }

  // سؤال اليوم
  if (/^\s*(?:سؤال\s*اليوم|سؤال\s*النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const q = dailyQuestion();
    await docSetVal(env, `dq:${chatId}`, { i: q.i });
    await send(`سؤال اليوم:\n${q.q}\n\n(قول «الإجابة» لما تحب تعرفها)`);
    return true;
  }
  if (/^\s*(?:الإجابة|الاجابة|الجواب)\s*[؟!.،]*\s*$/i.test(t)) {
    const st = await docGetVal(env, `dq:${chatId}`);
    if (!st || st.i == null) { await send("مفيش سؤال مفتوح. قول «سؤال اليوم» الأول."); return true; }
    const q = QUESTIONS[st.i % QUESTIONS.length];
    await send(`الإجابة: ${q.a}\n\n${q.note || ""}`.trim());
    return true;
  }

  // تحدي ٧ أيام
  const ch7 = t.match(/^\s*(?:تحدي|تحدى)\s*(?:٧|7|سبعة)\s*(?:أيام|ايام)?\s*(.{0,40})$/i);
  if (ch7) {
    const goal = (ch7[1] || "").trim() || "تحدي ٧ أيام";
    await docSetVal(env, `ch7:${chatId}`, { goal, days: [], start: cairoDayStr() });
    await send(`تمام، تحدي ٧ أيام: «${goal}».\nكل يوم تخلصه قول «خلصت التحدي» وأنا أعدّ. أول يوم النهاردة.`);
    return true;
  }
  if (/^\s*(?:خلصت\s*التحدي|خلصت\s*تحدي\s*٧|عملت\s*تحدي\s*النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const st = await docGetVal(env, `ch7:${chatId}`);
    if (!st) { await send("مفيش تحدي شغال. قول «تحدي ٧ أيام …» الأول."); return true; }
    const today = cairoDayStr();
    st.days = st.days || [];
    if (st.days.includes(today)) { await send(`سجلت النهاردة خلاص ✅ — ${st.days.length}/7.`); return true; }
    st.days.push(today);
    await docSetVal(env, `ch7:${chatId}`, st);
    const n = st.days.length;
    await send(n >= 7
      ? `خلصت التحدي كامل 🎉 «${st.goal}» — ٧/٧. عايز تحدي جديد؟`
      : `تمام ✅ «${st.goal}» — ${n}/7. فاضل ${7 - n}.`);
    return true;
  }

  // جدول أسبوعي
  const wadd = t.match(/^\s*(?:حط|ضيف|أضف|اضف)\s*(?:في\s*)?(?:الجدول|جدولي)\s*(السبت|الأحد|الاحد|الاتنين|الاثنين|الثلاث|الأربع|الاربع|الخميس|الجمعة|الجمعه)?\s*(.{2,60})$/i);
  if (wadd) {
    const dayMap = { "السبت": 6, "الأحد": 0, "الاحد": 0, "الاتنين": 1, "الاثنين": 1, "الثلاث": 2, "الأربع": 3, "الاربع": 3, "الخميس": 4, "الجمعة": 5, "الجمعه": 5 };
    const wd = wadd[1] ? dayMap[wadd[1]] : cairoParts().wd ? { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[cairoParts().wd] : 0;
    const what = wadd[2].trim();
    const key = `week:${chatId}`;
    const list = ((await docGetVal(env, key)) || []).slice(-40);
    list.push({ wd, what, at: Date.now() });
    await docSetVal(env, key, list);
    const names = ["الأحد", "الاتنين", "الثلاث", "الأربع", "الخميس", "الجمعة", "السبت"];
    await send(`تمام، ضفت «${what}» يوم ${names[wd]}.`);
    return true;
  }
  if (/^\s*(?:الجدول|جدولي|جدول\s*الأسبوع|جدول\s*الاسبوع)\s*[؟!.،]*\s*$/i.test(t)) {
    const list = (await docGetVal(env, `week:${chatId}`)) || [];
    if (!list.length) { await send("جدولك فاضي. قول مثلًا: «حط في الجدول الخميس مراجعة رياضة»."); return true; }
    const names = ["الأحد", "الاتنين", "الثلاث", "الأربع", "الخميس", "الجمعة", "السبت"];
    const byDay = names.map((n, i) => ({ n, items: list.filter((x) => x.wd === i).map((x) => x.what) })).filter((d) => d.items.length);
    await send("جدولك الأسبوعي:\n" + byDay.map((d) => `${d.n}: ${d.items.join(" — ")}`).join("\n"));
    return true;
  }

  // شرح مصطلح
  const gm = t.match(/^\s*(?:اشرح|يعني\s*ايه|يعني\s*إيه|ايه\s*معنى|إيه\s*معنى)\s*(?:مصطلح\s*)?([\p{L}\p{N} _-]{2,30})\s*[؟!.،]*$/u);
  if (gm) {
    const k = gm[1].trim().toLowerCase();
    if (GLOSSARY[k]) { await send(GLOSSARY[k]); return true; }
  }

  // أحكام الصيام / الطهارة (أساسيات محلية متفق عليها)
  if (/^\s*(?:أحكام|احكام)\s*(?:الصيام|الصوم)\s*[؟!.،]*\s*$/i.test(t)) {
    await send("أحكام الصيام — الأساسيات:\n\n" +
      "• الوقت: من طلوع الفجر الصادق لحد غروب الشمس.\n" +
      "• النية: في الليل قبل الفجر (عند الجمهور في الفرض).\n" +
      "• اللي يبطل الصوم: الأكل والشرب عمدًا، الجماع، التقيؤ عمدًا، الحيض والنفاس، والحقن المغذية (عند كثير من المعاصرين).\n" +
      "• اللي يفطر بالأكل ناسيًا: صومه صحيح ويكمل.\n" +
      "• الأعذار: المرض والسفر (فطر وقضاء)، الحائض والنفساء (فطر وقضاء)، الحمل والرضاعة والكبر (على تفصيل: قضاء أو فدية).\n\n" +
      "في تفاصيل خلافية بين المذاهب — اسألني عن مسألة محددة (مثل «حكم الصيام للمسافر») وأقولك الخلاف باختصار.");
    return true;
  }
  if (/^\s*(?:أحكام|احكام)\s*(?:الطهارة|الوضوء|الغسل)\s*[؟!.،]*\s*$/i.test(t)) {
    await send("أحكام الطهارة — الأساسيات:\n\n" +
      "• الوضوء فرائضه: غسل الوجه، غسل اليدين للمرفقين، مسح الرأس، غسل الرجلين للمكعبين، والترتيب (والموالاة عند الحنابلة).\n" +
      "• نواقض الوضوء: الخارج من السبيلين، النوم المستغرق، زوال العقل، ولمس الفرج بشهوة (عند الشافعية والحنابلة)، وأكل لحم الإبل (عند الحنابلة).\n" +
      "• الغسل يجب من: الجنابة، والحيض والنفاس.\n" +
      "• التيمم: بديل عن الوضوء/الغسل عند فقد الماء أو العجز عنه بالمرض.\n\n" +
      "التفاصيل الخلافية كتير — اسألني عن حالة محددة وأقولك الأقوال.");
    return true;
  }

  // حاسبة سريعة
  const calc = t.match(/^\s*(?:احسب|احسبلي|كام|كم)\s+([0-9+\-*/().\s%]{3,60})\s*[؟=]?\s*$/);
  if (calc && /[0-9]/.test(calc[1]) && /[+\-*/%]/.test(calc[1])) {
    try {
      const expr = calc[1].replace(/[^0-9+\-*/().% ]/g, "");
      const val = Function("'use strict';return (" + expr + ")")();
      if (typeof val === "number" && isFinite(val)) {
        await send(`${expr.trim()} = ${Math.round(val * 1e6) / 1e6}`);
        return true;
      }
    } catch (e) { /* مش حساب */ }
  }

  // قائمة مهام
  const tadd = t.match(/^\s*(?:ضيف|أضف|اضف)\s*(?:مهمة|مهمه)\s*(.{2,120})$/i);
  if (tadd) {
    const key = `todo:${chatId}`;
    const list = ((await docGetVal(env, key)) || []).slice(-50);
    list.push({ t: tadd[1].trim(), done: false, at: Date.now() });
    await docSetVal(env, key, list);
    await send(`ضفت مهمة ✅ عندك ${list.filter((x) => !x.done).length} مهمة مفتوحة.`);
    return true;
  }
  if (/^\s*(?:مهامي|المهام|قائمة\s*المهام)\s*[؟!.،]*\s*$/i.test(t)) {
    const list = (await docGetVal(env, `todo:${chatId}`)) || [];
    if (!list.length) { await send("مفيش مهام. قول «ضيف مهمة …» وأنا أسجّلها."); return true; }
    await send("مهامك:\n" + list.map((x, i) => `${i + 1}. ${x.done ? "✅" : "▫️"} ${x.t}`).join("\n") + "\n\nقول «خلصت مهمة رقم» أو «امسح المهام».");
    return true;
  }
  const tdone = t.match(/^\s*(?:خلصت|تميت)\s*(?:مهمة|مهمه)\s*(?:رقم\s*)?(\d{1,2})\s*[؟!.،]*$/i);
  if (tdone) {
    const key = `todo:${chatId}`;
    const list = (await docGetVal(env, key)) || [];
    const i = Number(tdone[1]) - 1;
    if (!list[i]) { await send("الرقم ده مش موجود في مهامك. قول «مهامي» تشوف الأرقام."); return true; }
    list[i].done = true;
    await docSetVal(env, key, list);
    await send(`تمام ✅ «${list[i].t}» اتقفلت. فاضل ${list.filter((x) => !x.done).length}.`);
    return true;
  }
  if (/^\s*(?:امسح|مسح)\s*(?:كل\s*)?(?:المهام|مهامي)\s*[؟!.،]*\s*$/i.test(t)) {
    await docDelVal(env, `todo:${chatId}`);
    await send("مسحت كل المهام.");
    return true;
  }

  // مصاريف
  const exp = t.match(/^\s*(?:صرفت|دفعت|مصروف)\s*(\d+(?:\.\d+)?)\s*(?:جنيه|جنية|ج|egp|ريال|دولار|\$)?\s*(.{0,40})$/i);
  if (exp) {
    const key = `exp:${chatId}`;
    const list = ((await docGetVal(env, key)) || []).slice(-300);
    list.push({ amt: Number(exp[1]), what: (exp[2] || "").trim() || "مصروف", at: Date.now() });
    await docSetVal(env, key, list);
    const total = list.reduce((s, x) => s + x.amt, 0);
    await send(`اتسجل: ${exp[1]} — ${(exp[2] || "").trim() || "مصروف"}. إجمالي مسجل: ${Math.round(total * 100) / 100}.`);
    return true;
  }
  if (/^\s*(?:مصاريفي|المصاريف|مصاريف\s*الشهر)\s*[؟!.،]*\s*$/i.test(t)) {
    const list = (await docGetVal(env, `exp:${chatId}`)) || [];
    if (!list.length) { await send("مفيش مصاريف مسجلة. قول «صرفت ٥٠ أكل»."); return true; }
    const byWhat = {};
    for (const x of list) byWhat[x.what] = (byWhat[x.what] || 0) + x.amt;
    const total = list.reduce((s, x) => s + x.amt, 0);
    const top = Object.entries(byWhat).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `• ${k}: ${Math.round(v * 100) / 100}`).join("\n");
    await send(`إجمالي مصاريفك: ${Math.round(total * 100) / 100} (${list.length} عملية)\n\nأكتر حاجات:\n${top}`);
    return true;
  }

  // عدّاد المية
  if (/^\s*(?:شربت\s*(?:كوباية|كوبايه|مية|مياه)|كوباية\s*مية)\s*[؟!.،]*\s*$/i.test(t)) {
    const key = `water:${chatId}`;
    const today = cairoDayStr();
    const st = (await docGetVal(env, key)) || {};
    const n = (st.day === today ? st.n : 0) + 1;
    await docSetVal(env, key, { day: today, n });
    await send(n >= 8 ? `تمام 💧 ${n}/8 — كملت هدف المية النهاردة.` : `💧 ${n}/8 كوباية النهاردة. فاضل ${8 - n}.`);
    return true;
  }
  if (/^\s*(?:عداد\s*المية|المية|مية النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const st = (await docGetVal(env, `water:${chatId}`)) || {};
    const n = st.day === cairoDayStr() ? st.n : 0;
    await send(`شربت ${n}/8 كوباية النهاردة.`);
    return true;
  }

  // BMI
  const bmi = t.match(/طول[يى]?\s*(\d{2,3})\s*(?:سم|سنتيمتر)?\s*و?\s*وزن[يى]?\s*(\d{2,3})/i) || t.match(/وزن[يى]?\s*(\d{2,3})\s*(?:كجم|كيلو)?\s*و?\s*طول[يى]?\s*(\d{2,3})/i);
  if (bmi) {
    let h = Number(bmi[1]), w = Number(bmi[2]);
    if (h < 100) h *= 100; // لو بالأمتار
    const m = h / 100;
    const v = w / (m * m);
    const cat = v < 18.5 ? "نقص وزن" : v < 25 ? "وزن طبيعي" : v < 30 ? "زيادة وزن" : "سمنة";
    await send(`مؤشر كتلة الجسم: ${Math.round(v * 10) / 10} — ${cat}.\n(المعادلة: الوزن ÷ مربع الطول بالمتر. ده مؤشر عام مش تشخيص طبي.)`);
    return true;
  }

  // عد تنازلي لتاريخ
  const cd = t.match(/(?:باقي|فاضل|كام\s*يوم)\s*(?:كام\s*يوم\s*)?(?:على|لـ|ل)\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{4})/i);
  if (cd) {
    const target = new Date(Number(cd[3]), Number(cd[2]) - 1, Number(cd[1]), 0, 0, 0);
    if (isNaN(target.getTime())) { await send("التاريخ مش مفهوم. اكتبه كده: 1/3/2027"); return true; }
    const days = Math.ceil((target.getTime() - Date.now()) / 86400000);
    await send(days >= 0 ? `باقي ${days} يوم على ${cd[1]}/${cd[2]}/${cd[3]}.` : `التاريخ ده عدّى بـ${-days} يوم.`);
    return true;
  }

  // نسبة مئوية
  const pct = t.match(/(\d+(?:\.\d+)?)\s*(?:%|في\s*المية|بالمية|٪)\s*(?:من|منين)\s*(\d+(?:\.\d+)?)/i) || t.match(/نسبة\s*(\d+(?:\.\d+)?)\s*(?:%|في\s*المية)\s*من\s*(\d+(?:\.\d+)?)/i);
  if (pct) {
    const a = Number(pct[1]), b = Number(pct[2]);
    await send(`${a}% من ${b} = ${Math.round((a * b / 100) * 100) / 100}`);
    return true;
  }

  // تقسيم فاتورة
  const split = t.match(/(?:قسّم|قسم|اقسم)\s*(\d+(?:\.\d+)?)\s*(?:جنيه|جنية)?\s*على\s*(\d{1,2})/i);
  if (split) {
    const total = Number(split[1]), n = Number(split[2]);
    if (n > 0) { await send(`${total} على ${n} = ${Math.round((total / n) * 100) / 100} للفرد.`); return true; }
  }

  // أرقام الطوارئ
  if (/^\s*(?:أرقام|ارقام)\s*(?:الطوارئ|الطواري)\s*[؟!.،]*\s*$/i.test(t)) {
    await send("أرقام الطوارئ في مصر:\n• الإسعاف: 123\n• الشرطة: 122\n• المطافئ: 180\n• المرور: 128\n• الأمن العام: 153\n• الكهرباء: 121\n• المياه: 125");
    return true;
  }

  // اقتباس اليوم
  if (/^\s*(?:اقتباس\s*اليوم|اقتباس|حكمة\s*اليوم)\s*[؟!.،]*\s*$/i.test(t)) {
    const d = cairoParts();
    const q = QUOTES[(d.y * 1000 + d.mo * 40 + d.d) % QUOTES.length];
    await send(`«${q.t}»\n— ${q.by}`);
    return true;
  }

  // بومودورو
  const pomo = t.match(/^\s*(?:بومودورو|ابدأ\s*بومودورو)\s*(\d{1,3})?\s*[؟!.،]*\s*$/i);
  if (pomo) {
    const mins = Number(pomo[1] || 25);
    const rec = await addReminder(env, chatId, Date.now() + mins * 60000, `خلصت ${mins} دقيقة تركيز — خد بريك ٥ دقايق`);
    if (!rec.saved) { await send("مش قادر أسجل المؤقت دلوقتي. جرّب تاني."); return true; }
    await send(`تمام، بومودورو ${mins} دقيقة. هفكرك أول ما يخلص. ركّز على حاجة واحدة بس.`);
    return true;
  }

  // التاريخ الهجري
  const HIJRI_MONTHS = ["محرم","صفر","ربيع أول","ربيع آخر","جمادى أولى","جمادى آخرة","رجب","شعبان","رمضان","شوال","ذو القعدة","ذو الحجة"];
  async function hijriToday() {
    const key = `hijri:${cairoDayStr()}`;
    const cached = await docGetVal(env, key);
    if (cached) return cached;
    const d = cairoParts();
    const dd = String(d.d).padStart(2, "0"), mm = String(d.mo).padStart(2, "0");
    const r = await fetch(`https://api.aladhan.com/v1/gToH/${dd}-${mm}-${d.y}`);
    if (!r.ok) throw new Error("hijri api");
    const j = await r.json();
    const h = j?.data?.hijri;
    if (!h) throw new Error("hijri parse");
    const out = { d: Number(h.day), m: Number(h.month.number), y: Number(h.year) };
    await docSetVal(env, key, out);
    return out;
  }
  if (/^\s*(?:التاريخ\s*الهجري|النهاردة\s*كام\s*هجري|تاريخ\s*اليوم\s*الهجري|هجري\s*النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    try {
      const h = await hijriToday();
      await send(`النهاردة ${h.d} ${HIJRI_MONTHS[h.m - 1]} ${h.y} هـ.`);
    } catch (e) { await send("مش قادر أجيب التاريخ الهجري دلوقتي، جرّب تاني."); }
    return true;
  }
  const hconv = t.match(/^\s*(?:حوّل|حول|هجري|ميلادي)\s*(?:تاريخ\s*)?(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{2,4})\s*(?:ل\s*)?(هجري|هـ|ه|ميلادي)?\s*[؟!.،]*$/i);
  if (hconv) {
    const a = Number(hconv[1]), b = Number(hconv[2]);
    let y = Number(hconv[3]); if (y < 100) y += 1400;
    const isHijri = y < 1700;
    try {
      const url = isHijri
        ? `https://api.aladhan.com/v1/hToG/${String(a).padStart(2,"0")}-${String(b).padStart(2,"0")}-${y}`
        : `https://api.aladhan.com/v1/gToH/${String(a).padStart(2,"0")}-${String(b).padStart(2,"0")}-${y}`;
      const r = await fetch(url);
      const j = await r.json();
      if (isHijri) {
        const g = j?.data?.gregorian;
        if (!g) throw new Error("x");
        await send(`${a}/${b}/${y} هـ = ${g.day}/${g.month.number}/${g.year} م.`);
      } else {
        const h = j?.data?.hijri;
        if (!h) throw new Error("x");
        await send(`${a}/${b}/${y} م = ${Number(h.day)} ${HIJRI_MONTHS[Number(h.month.number) - 1]} ${h.year} هـ.`);
      }
    } catch (e) { await send("التاريخ مش مفهوم أو الخدمة مش متاحة. اكتبه كده: «حوّل 16/12/2026 لهجري»."); }
    return true;
  }

  // تذكير شرب المية كل ساعتين
  if (/^\s*(?:فعّل|فعل|شغّل|شغل)\s*(?:تذكير\s*)?(?:المية|المياه)\s*[؟!.،]*$/i.test(t)) {
    await docSetVal(env, `waterRem:${chatId}`, { on: true, last: 0 });
    await send("تمام، هفكرك تشرب مية كل ساعتين من ٨ الصبح لحد ١٠ بالليل. تقفله بـ«وقف تذكير المية».");
    return true;
  }
  if (/^\s*(?:وقف|أوقف|اطفي|اقفل)\s*(?:تذكير\s*)?(?:المية|المياه)\s*[؟!.،]*$/i.test(t)) {
    await docDelVal(env, `waterRem:${chatId}`);
    await send("قفلت تذكير المية.");
    return true;
  }

  // زكاة الذهب/الفضة/المال
  const zk = t.match(/^\s*زكا(?:ة|ه)\s*(ذهب|فضة|فضه|مال|فلوس)?\s*(\d+(?:\.\d+)?)\s*(جرام|جم|جنيه|ج)?\s*(?:سعر\s*(?:الجرام|الجرام)?\s*(\d+(?:\.\d+)?))?/i);
  if (zk) {
    const kind = zk[1] || "مال";
    const qty = Number(zk[2]);
    const price = zk[4] ? Number(zk[4]) : null;
    if (kind === "مال" || kind === "فلوس") {
      const nisab = 85 * (price || 0);
      const z = qty / 40;
      await send(`زكاة المال: ${qty} × ٢.٥٪ = ${Math.round(z * 100) / 100}.\n(النصاب يعادل ٨٥ جرام ذهب — لو عندك سعر الجرام قول «زكاة ذهب 85 سعر الجرام …».)`);
      return true;
    }
    if (!price) {
      await send(`عايز أعرف سعر الجرام النهاردة عشان أحسب النصاب. قول: «زكاة ${kind} ${qty} جرام سعر الجرام 3000».`);
      return true;
    }
    const nisabG = kind === "ذهب" ? 85 : 595;
    const value = qty * price;
    if (qty < nisabG) {
      await send(`${qty} جرام ${kind} أقل من النصاب (${nisabG} جرام) — مفيش زكاة عليها.`);
      return true;
    }
    await send(`قيمة ${qty} جرام ${kind} = ${Math.round(value)}.\nالزكاة (٢.٥٪) = ${Math.round((value / 40) * 100) / 100}.\n(النصاب ${nisabG} جرام ${kind} — وسعر الجرام اللي استخدمته ${price}.)`);
    return true;
  }

  // ملخص اليوم
  if (/^\s*(?:ملخص\s*(?:يومي|اليوم|النهاردة)|لخص\s*يومي|إيه\s*أخباري\s*النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const today = cairoDayStr();
    const todos = (await docGetVal(env, `todo:${chatId}`)) || [];
    const open = todos.filter((x) => !x.done);
    const exps = (await docGetVal(env, `exp:${chatId}`)) || [];
    const todayExp = exps.filter((x) => cairoDayStr(x.at) === today);
    const w = (await docGetVal(env, `water:${chatId}`)) || {};
    const wN = w.day === today ? w.n : 0;
    const ch7 = (await docGetVal(env, `ch7:${chatId}`)) || {};
    const habit = (await docGetVal(env, `habit:${chatId}`)) || {};
    const wird = (await docGetVal(env, `wird:${chatId}`)) || {};
    const lines = [
      `ملخص ${today}:`,
      `• مهام مفتوحة: ${open.length}${open.length ? " — " + open.slice(0, 3).map((x) => x.t).join(" / ") : ""}`,
      `• مصاريف النهاردة: ${Math.round(todayExp.reduce((s, x) => s + x.amt, 0) * 100) / 100} (${todayExp.length} عملية)`,
      `• مية: ${wN}/8`,
      habit.name ? `• عادة «${habit.name}»: ${(habit.days || []).includes(today) ? "اتعملت ✅" : "لسه"}` : "",
      ch7.goal ? `• تحدي ٧ أيام «${ch7.goal}»: ${(ch7.days || []).length}/7` : "",
      wird.day === today && wird.n ? `• وردك: ${wird.n}` : "",
    ].filter(Boolean);
    await send(lines.join("\n"));
    return true;
  }

  // حاسبة تقسيط / قرض
  const loan = t.match(/(?:قسط|تقسيط|قرض)\s*(\d{3,9})\s*(?:على|لمدة|في)\s*(\d{1,2})\s*(?:شهر|شهور|سنة|سنين|سنه)?\s*[؟!.،]*\s*$/i);
  if (loan) {
    let amount = Number(loan[1]), months = Number(loan[2]);
    if (/(سنة|سنين|سنه)/i.test(loan[0])) months *= 12;
    if (months > 0) {
      const per = amount / months;
      await send(`${amount} على ${months} شهر = ${Math.round(per * 100) / 100} في الشهر (بدون فوايد).\nلو فيه فايدة، قول النسبة: «قسط 50000 على 12 شهر فايدة 10%».`);
      return true;
    }
  }
  const loanInt = t.match(/(?:قسط|تقسيط|قرض)\s*(\d{3,9})\s*(?:على|لمدة|في)\s*(\d{1,2})\s*(?:شهر|شهور)\s*(?:فايدة|فائدة|بفايدة)\s*(\d{1,2}(?:\.\d+)?)\s*%?/i);
  if (loanInt) {
    const amount = Number(loanInt[1]), months = Number(loanInt[2]), rate = Number(loanInt[3]) / 100;
    const total = amount * (1 + rate);
    await send(`قسط ${amount} على ${months} شهر بفايدة ${loanInt[3]}%:\nالإجمالي ${Math.round(total)} → ${Math.round((total / months) * 100) / 100} في الشهر.\n(حساب بسيط مش جدول أقساط بنكي.)`);
    return true;
  }

  // سجل مذاكرة
  const study = t.match(/^\s*(?:ذاكرت|خلصت\s*مذاكرة)\s*(\d{1,3})?\s*(?:دقيقة|دقايق|ساعة|ساعات|ساعتين)?\s*(.{0,40})$/i);
  if (study) {
    const hours = /(ساعة|ساعات|ساعتين)/i.test(study[0]);
    let mins;
    if (study[1]) mins = Number(study[1]) * (hours ? 60 : 1);
    else if (/ساعتين/i.test(study[0])) mins = 120;
    else if (hours) mins = 60;
    else mins = 25;
    const key = `study:${chatId}`;
    const list = ((await docGetVal(env, key)) || []).slice(-200);
    list.push({ mins, what: (study[2] || "").trim(), at: Date.now() });
    await docSetVal(env, key, list);
    const today = cairoDayStr();
    const todayMins = list.filter((x) => cairoDayStr(x.at) === today).reduce((s, x) => s + x.mins, 0);
    await send(`اتسجل ✅ ${mins} دقيقة. مجموع النهاردة: ${todayMins} دقيقة.`);
    return true;
  }
  if (/^\s*(?:سجل\s*المذاكرة|مذاكرتي|مذاكرة\s*النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const list = (await docGetVal(env, `study:${chatId}`)) || [];
    const today = cairoDayStr();
    const todayMins = list.filter((x) => cairoDayStr(x.at) === today).reduce((s, x) => s + x.mins, 0);
    const week = list.filter((x) => Date.now() - x.at < 7 * 86400000).reduce((s, x) => s + x.mins, 0);
    await send(`النهاردة: ${todayMins} دقيقة.\nآخر ٧ أيام: ${Math.round(week / 60 * 10) / 10} ساعة (${list.filter((x) => Date.now() - x.at < 7 * 86400000).length} جلسة).`);
    return true;
  }

  // حديث النهاردة / اشرح حديث
  if (/^\s*(?:حديث\s*النهاردة|حديث\s*اليوم|اشرح\s*حديث)\s*[؟!.،]*\s*$/i.test(t)) {
    const h = dailyHadith();
    await docSetVal(env, `lastHadith:${chatId}`, { text: h.matn, ref: h.ref });
    await send(`«${h.matn}»\n\n— ${h.ref}\n\nقول «اشرحه» وأنا أشرحه وأطلع الدروس المستفادة.`);
    return true;
  }

  // تذكير متكرر
  if (/^\s*كل\s+/.test(t) && /(فكرني|ذكرني|كل)/.test(t)) {
    if (await recurringReminder(env, chatId, t, send)) return true;
  }

  // امتحان
  // اختبار مستوى اللغة
  if (/^\s*(?:اختبر\s*مستوايا|اختبر\s*مستواي|اختبار\s*مستوى|امتحن\s*مستواي)\s*[؟!.،]*\s*$/i.test(t)) {
    const st = (await docGetVal(env, `lang:${chatId}`)) || {};
    const words = st.words || [];
    if (words.length < 3) { await send("محتاج كلمات الأول. قول «كلمات النهاردة» وبعدين «اختبر مستواي»."); return true; }
    const pick = words.slice(0, 3);
    await docSetVal(env, `lvl:${chatId}`, { i: 0, score: 0, pick });
    await send(`اختبار مستوى — ٣ أسئلة.\nس١: يعني إيه «${pick[0].en}»؟`);
    return true;
  }

  const qz = t.match(/^\s*(?:اختبرني|امتحني|اختبرنى)\s*(?:في|فى|عن)?\s*(.{2,40})$/i);
  if (qz) {
    const ok = await startQuiz(env, chatId, qz[1].trim(), send);
    if (!ok) await send("مش قادر أجهز الامتحان دلوقتي، جرّب تاني.");
    return true;
  }
  if (await answerQuiz(env, chatId, t, send)) return true;

  // كارت آية
  const cardm = t.match(/(?:كارت|بطاقة|بوست)\s*(?:لـ|ل|عن)?\s*(.{2,40})/i);
  if (cardm) {
    const q = cardm[1].trim();
    let ref = null;
    const nq = normAr(q);
    for (const k of Object.keys(FAMOUS)) if (nq.includes(normAr(k))) { ref = FAMOUS[k]; break; }
    if (!ref) {
      const nr = q.match(/(\d{1,3})\s*[:\/]\s*(\d{1,3})/);
      if (nr) ref = `${nr[1]}:${nr[2]}`;
    }
    if (!ref) {
      const sn = surahNumberFromText(q);
      const ay = q.match(/اية\s*(\d{1,3})|آية\s*(\d{1,3})/);
      if (sn) ref = `${sn}:${ay ? (ay[1] || ay[2]) : 1}`;
    }
    if (ref) {
      const card = await ayahCard(env, ref);
      if (card) { await send(card); return true; }
    }
    await send("قولي الآية: «اعملي كارت لآية الكرسي» أو «كارت 2:255».");
    return true;
  }

  // تفسير
  const tm = t.match(/^\s*(?:فسّر|فسر|فسّرلي|فسرلي|فسرلى|تفسير)\s*(?:لي|لى)?\s*(.{2,})$/i);
  if (tm) {
    const q = tm[1].trim();
    let ref = null;
    const nq = normAr(q);
    for (const k of Object.keys(FAMOUS)) if (nq.includes(normAr(k))) { ref = FAMOUS[k]; break; }
    if (!ref) {
      const numRef = q.match(/(\d{1,3})\s*[:\/]\s*(\d{1,3})/);
      if (numRef) ref = `${numRef[1]}:${numRef[2]}`;
    }
    let wholeSurah = null;
    if (!ref) {
      const sn = surahNumberFromText(q);
      const ay = q.match(/اية\s*(\d{1,3})|آية\s*(\d{1,3})/);
      if (sn) { ref = `${sn}:${ay ? (ay[1] || ay[2]) : 1}`; if (!ay) wholeSurah = sn; }
    }
    if (wholeSurah) {
      try {
        const idx = await quranIndex(env);
        const ayat = (idx || []).filter((r) => r[0] === wholeSurah).map((r) => r[1]);
        const take = ayat.slice(0, 5);
        const parts = [];
        const seen = new Map();
        for (const a of take) {
          try {
            const t3 = await tafsirOf(env, `${wholeSurah}:${a}`);
            const key = t3.text.slice(0, 80);
            if (seen.has(key)) {
              const rec = seen.get(key);
              rec.to = a;
              rec.line = `آية ${rec.from}${rec.to > rec.from ? `-${rec.to}` : ""}: ${rec.text}`;
            } else {
              const rec = { from: a, to: a, text: t3.text, line: `آية ${a}: ${t3.text}` };
              seen.set(key, rec);
              parts.push(rec);
            }
          } catch (e) { /* skip */ }
        }
        if (parts.length) {
          await send(`تفسير سورة ${SURAH_NAMES[wholeSurah - 1]} (التفسير الميسر):\n\n${parts.map((p) => p.line).join("\n\n")}`);
        } else {
          await send("التفسير مش متاح عندي للسورة دي دلوقتي.");
        }
      } catch (e) { await send("مش قادر أجيب التفسير دلوقتي."); }
      return true;
    }
    if (!ref) { await send("قولي الآية أو السورة: «فسّرلي آية الكرسي» أو «تفسير سورة العصر» أو «تفسير 2:255»."); return true; }
    try {
      const t2 = await tafsirOf(env, ref);
      const [sn, an] = ref.split(":");
      const name = SURAH_NAMES[Number(sn) - 1] || "";
      await send(`${t2.text}\n\n(التفسير الميسر — سورة ${name}، آية ${an})`);
    } catch (e) {
      await send("التفسير مش متاح عندي للآية دي دلوقتي.");
    }
    return true;
  }

  // آيات عن موضوع
  // ملاحظة: لو السؤال عن مكان الآية أو رقمها مش بحث عن موضوع، لازم يروح للموديل
  const asksWhere = /(في\s*أي\s*سورة|أي\s*سورة|ايه\s*رقم|رقم\s*(ال)?آية|كام\s*آية|مين\s*نزل|سبب\s*النزول|معنى\s*آية|آية\s*الكرسي|تفسير|فسّر|فسر|اشرح)/i.test(t);
  const am = t.match(/(?:آيات|ايات|آية|اية|دوّرلي على آيات|دورلي على آيات)\s*(?:عن|في|بتتكلم عن|تتكلم عن)?\s*(.{3,40})/i);
  if (!asksWhere && am && /(آيات|ايات|اية|آية)/.test(t) && !/^(اية|آية)$/.test(am[1].trim())) {
    const q = am[1].replace(/[؟!.،]/g, " ").trim();
    try {
      const hits = await searchQuran(env, q, 4);
      if (hits && hits.length) {
        const body = hits.map((h) => `«${h.text}»\n(سورة ${SURAH_NAMES[h.surah - 1] || h.surah} — آية ${h.ayah})`).join("\n\n");
        await send(body);
      } else if (hits) {
        await send(`مفيش آية فيها الكلمة دي بالظبط. جرّب كلمة تانية زي «الصبر» أو «الرزق».`);
      } else {
        await send("قاعدة القرآن لسه بتتحمّل، جرّب تاني بعد شوية.");
      }
    } catch (e) { await send("مش قادر أدور في القرآن دلوقتي."); }
    return true;
  }

  // أذكار
  const dh = t.match(/^\s*(?:أذكار|اذكار)\s*(الصباح|المساء|النوم|الاستيقاظ)?\s*[؟!.،]*\s*$/i);
  if (dh) {
    const kind = dh[1] || "الصباح";
    try {
      const items = await adhkar(kind);
      if (!items.length) { await send("مش لاقي الأذكار دلوقتي."); return true; }
      const body = items.map((x, i) => `${i + 1}. ${x.slice(0, 400)}`).join("\n\n");
      await send(`أذكار ${kind} (من حصن المسلم):\n\n${body}`);
    } catch (e) { await send("مش قادر أجيب الأذكار دلوقتي."); }
    return true;
  }

  // آية يومية (opt-in)
  if (AYAH_TOGGLE_RE.test(t)) {
    const key = `daily:${chatId}`;
    const cur = await kv.get(key);
    if (cur) { await kv.delete(key); await send("قفلت الآية اليومية. لو عايزها تاني قول «آية يومية»."); }
    else { await sput(env, key, "1"); await send("تمام، هبعتلك آية كل يوم الساعة ٨ الصبح بتوقيت القاهرة. تقفلها بكلمة «وقف الآية»."); }
    return true;
  }

  return false;
}

/** بيتبعت من الـcron: تذكيرات مستحقة + آية يومية */
export async function runCron(env, kind) {
  const out = [];
  if (kind === "reminders") {
    const due = await dueReminders(env);
    for (const r of due) {
      out.push(r);
      let ok = false, err = "";
      try {
        const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: r.chatId, text: `⏰ تذكير: ${r.what}` }),
        });
        const j = await res.json().catch(() => ({}));
        ok = !!(j && j.ok);
        if (!ok) err = String(j && j.description || res.status).slice(0, 120);
      } catch (e) { err = String(e).slice(0, 120); }
      // سجل إرسال في الـDO عشان الإثبات
      const store = (await idxRead(env)) || {};
      const logKey = `sentlog:${r.chatId}`;
      const log = Array.isArray(store[logKey]) ? store[logKey] : [];
      log.push({ at: Date.now(), what: r.what, ok, err, msgId: null });
      store[logKey] = log.slice(-20);
      await idxWrite(env, store);
    }
  }
  if (kind === "daily") {
    const stampKey = `dailysent:${cairoDayStr()}`;
    if (await sgetF(env, stampKey)) return out;
    await sput(env, stampKey, "1", { expirationTtl: 172800 });
    let cursor;
    do {
      const page = await env.STATE.list({ prefix: "daily:", cursor });
      for (const k of page.keys) {
        const chatId = k.name.slice(6);
        const ref = DAILY_VERSES[Math.floor(Math.random() * DAILY_VERSES.length)];
        try {
          const a = await fetchAyah(ref);
          await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: `🌿 آية النهاردة:\n${a.text}\n\n(سورة ${a.surah} — آية ${a.number})` }),
          });
        } catch (e) { /* نسيبها لبكرة */ }
      }
      cursor = page.cursor;
    } while (cursor);
  }
  return out;
}

async function tgSend(env, chatId, text) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}

/** أي رسالة بتيجي من مستخدم: نصّف أي تذكيرات مستحقة عليه على طول قبل الرد */
export async function flushForChat(env, chatId) {
  const key = `rem:${chatId}`;
  const list = (await docGetVal(env, key)) || [];
  if (!list.length) return 0;
  const now = Date.now();
  const due = list.filter((r) => r.at <= now);
  if (!due.length) return 0;
  await docSetVal(env, key, list.filter((r) => r.at > now));
  for (const r of due) await tgSend(env, chatId, `⏰ تذكير: ${r.what}`);
  return due.length;
}

// ---------------------------------------------------------------- مؤقّت داخلي (Durable Object alarm)
// كرون كلاودفلير مش بينفّذ على الحساب ده، فبنستخدم alarm بتاع Durable Object كل دقيقة
export class Ticker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch() {
    const a = await this.state.storage.getAlarm();
    if (a === null) await this.state.storage.setAlarm(Date.now() + 20000);
    return new Response(JSON.stringify({ ok: true, alarm: a }), { headers: { "content-type": "application/json" } });
  }
  async alarm() {
    try {
      await runTicks(this.env);
    } catch (e) { /* منسيبش المؤقت يقف */ }
    await this.state.storage.setAlarm(Date.now() + 60000);
  }
}

export async function runTicks(env) {
  const now = Date.now();
  // اتشالت: نبضة كل دقيقة كانت بتضيع كتابات من غير أي قارئ
  await runCron(env, "reminders");
  const cp = cairoParts(now);
  const h = cp.h;
  // تذكيرات متكررة (كل جمعة مثلاً)
  try {
    const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const today = cairoDayStr(now);
    const store = (await idxRead(env)) || {};
    let changed = false;
    for (const key of Object.keys(store)) {
      if (!key.startsWith("rrem:")) continue;
      const list = Array.isArray(store[key]) ? store[key] : [];
      for (const r of list) {
        if (!r || r.wd !== wdMap[cp.wd] || r.hour !== h) continue;
        const stamp = `rr:${key}:${today}:${r.hour}`;
        if (store[stamp]) continue;
        store[stamp] = 1;
        changed = true;
        await tgSend(env, key.slice(5), `🔁 تذكير أسبوعي: ${r.what}`);
      }
    }
    if (changed) await idxWrite(env, store);
  } catch (e) {}
  // تذكير شرب المية كل ساعتين (٨ص - ١٠م)
  try {
    if (h >= 8 && h <= 22 && h % 2 === 0 && cp.mi < 2) {
      const store = (await idxRead(env)) || {};
      let changed = false;
      for (const key of Object.keys(store)) {
        if (!key.startsWith("waterRem:")) continue;
        const st = store[key] || {};
        if (!st.on) continue;
        if (st.last && now - st.last < 110 * 60000) continue;
        const chatId = key.slice(9);
        const w = (await docGetVal(env, `water:${chatId}`)) || {};
        const n = w.day === cairoDayStr() ? w.n : 0;
        if (n >= 8) continue;
        await tgSend(env, chatId, `💧 فاكر المية؟ شربت ${n}/8 النهاردة.`);
        st.last = now;
        store[key] = st;
        changed = true;
      }
      if (changed) await idxWrite(env, store);
    }
  } catch (e) {}

  if (h === 8) { try { await runCron(env, "daily"); } catch (e) {} }
  if (h === 7) {
    const stampKey = `subsent:${cairoDayStr(now)}`;
    if (!(await sgetF(env, stampKey))) {
      await sput(env, stampKey, "1", { expirationTtl: 172800 });
      try { const billing = await import("./billing.js"); await billing.default.dailyCheck(env); } catch (e) {}


    }
  }
}

// ---------------------------------------------------------------- منيو المميزات (مصدر واحد للحقيقة)
export const FEATURES = [
  { group: "دين", name: "مواقيت الصلاة", example: "«مواقيت الصلاة»", live: true },
  { group: "دين", name: "آية يومية على تليجرام", example: "«آية يومية»", live: true },
  { group: "دين", name: "بحث في القرآن", example: "«دوّرلي على آيات عن الصبر»", live: true },
  { group: "دين", name: "تفسير الآيات (الميسر)", example: "«فسّرلي آية الكرسي»", live: true },
  { group: "دين", name: "أذكار الصباح والمساء والنوم", example: "«أذكار الصباح»", live: true },
  { group: "دين", name: "أذكار بعد الصلاة", example: "«أذكار بعد الصلاة»", live: true },
  { group: "مذاكرة", name: "سؤال اليوم", example: "«سؤال اليوم»", live: true },
  { group: "مذاكرة", name: "تحدي ٧ أيام", example: "«تحدي ٧ أيام مذاكرة»", live: true },
  { group: "دين", name: "أحكام وأسئلة دينية", example: "«ايه حكم صلاة الوتر؟»", live: true },
  { group: "تنظيم", name: "تذكيرات", example: "«فكرني بكرة ٧ الصبح أذاكر»", live: true },
  { group: "تنظيم", name: "ملاحظات بوسوم", example: "«احفظ ده … #مذاكرة» وبعدين «ملاحظاتي بوسم مذاكرة»", live: true },
  { group: "تنظيم", name: "جدول أسبوعي", example: "«حط في الجدول الخميس مراجعة»", live: true },
  { group: "أدوات", name: "حاسبة زكاة (مال/ذهب/فضة)", example: "«زكاة ذهب 100 سعر الجرام 3000»", live: true },
  { group: "دين", name: "التاريخ الهجري والتحويل", example: "«التاريخ الهجري» / «حوّل 16/12/2026 لهجري»", live: true },
  { group: "أدوات", name: "حاسبة سريعة", example: "«احسب 12*7+3»", live: true },
  { group: "أدوات", name: "نسبة مئوية وتقسيم فاتورة", example: "«15% من 200» / «قسم 300 على 4»", live: true },
  { group: "أدوات", name: "أرقام الطوارئ في مصر", example: "«أرقام الطوارئ»", live: true },
  { group: "مذاكرة", name: "بومودورو", example: "«بومودورو 25»", live: true },
  { group: "عام", name: "اقتباس اليوم", example: "«اقتباس اليوم»", live: true },
  { group: "تنظيم", name: "ملخص اليوم", example: "«ملخص يومي»", live: true },
  { group: "أدوات", name: "حاسبة تقسيط", example: "«قسط 50000 على 12 شهر»", live: true },
  { group: "مذاكرة", name: "سجل المذاكرة", example: "«ذاكرت 45 رياضة» / «مذاكرتي»", live: true },
  { group: "أدوات", name: "مؤشر كتلة الجسم", example: "«طولى 175 ووزنى 70»", live: true },
  { group: "أدوات", name: "عد تنازلي لتاريخ", example: "«باقي كام يوم على 1/3/2027»", live: true },
  { group: "تنظيم", name: "قائمة مهام", example: "«ضيف مهمة مراجعة» / «مهامي»", live: true },
  { group: "تنظيم", name: "تسجيل مصاريف", example: "«صرفت 50 أكل» / «مصاريفي»", live: true },
  { group: "صحة", name: "عدّاد شرب المية", example: "«شربت كوباية» / «عداد المية»", live: true },
  { group: "صحة", name: "تذكير مية كل ساعتين", example: "«فعّل تذكير المية»", live: true },
  { group: "أدوات", name: "قراءة ملفات وصور", example: "«ابعت PDF أو صورة وأنا أقراها»", live: true },
  { group: "أدوات", name: "عدّاد كلمات وحروف", example: "«عداد الكلمات …»", live: true },
  { group: "أدوات", name: "حاسبة عمر/تاريخ", example: "«بقالي من 1/5/2010»", live: true },
  { group: "أدوات", name: "تحويل وحدات", example: "«حوّل 5 كيلو»", live: true },
  { group: "مذاكرة", name: "امتحان ٥ أسئلة بتصحيح", example: "«اختبرني في الجغرافيا»", live: true },
  { group: "أدوات", name: "ترجمة أي لغة للعربي", example: "«ترجملي الكلام ده» — أو اعمل رد على أي رسالة واكتب «ترجمها»", live: true },
  { group: "إبداع", name: "خطط مسلسلات وأفلام (ديني وتاريخي)", example: "«اعمل مسلسل عن صلاح الدين» / «اعمل فيلم عن قصة يوسف»", live: true },
  { group: "إبداع", name: "صور مشاهد للمسلسل أو الفيلم", example: "«صور الحلقة ٢»", live: true },
  { group: "إبداع", name: "صفحات ويب", example: "«اعمل موقع عن مطعمي»", live: true },
  { group: "إبداع", name: "تطبيقات ويب", example: "«اعمل تطبيق مصاريفي» — بيشتغل في المتصفح ويتثبت على الشاشة", live: true },
  { group: "إبداع", name: "ألعاب للموبايل", example: "«اعمل لعبة بسيطة للموبايل»", live: true },
  { group: "إبداع", name: "منصات بسيطة", example: "«اعمل منصة أعرض فيها حاجاتي»", live: true },
  { group: "إبداع", name: "كود بوتات", example: "«اعمل بوت تليجرام للتنبيهات» — أكتب الكود وإنت بتشغله", live: true },
  { group: "إبداع", name: "كود بأي لغة برمجة تسميها", example: "«اكتب برنامج يحسب الفاتورة» وأنا أكتبه باللغة اللي تقولها — مش قايمة محددة", live: true },
  { group: "إبداع", name: "مشروع أندرويد كامل (APK على GitHub)", example: "«عايز تطبيق أندرويد APK» — أكتب المشروع كوتلن وGitHub Actions يبني الـAPK", live: true },
  { group: "عام", name: "أي سؤال في أي موضوع", example: "«اسألني أي حاجة»", live: true },
  { group: "عام", name: "فويس وصور", example: "«ابعت فويس» أو صورة وأنا أرد", live: true },
];

export function menuText() {
  const groups = [];
  for (const f of FEATURES) {
    if (!f.live) continue;
    let g = groups.find((x) => x.group === f.group);
    if (!g) { g = { group: f.group, items: [] }; groups.push(g); }
    g.items.push(`• ${f.name} — ${f.example}`);
  }
  return "دي الحاجات اللي بعملها دلوقتي:\n\n" + groups.map((g) => `${g.group}\n${g.items.join("\n")}`).join("\n\n")
    + "\n\nمش من ضمن اللي بعمله: مونتاج فيديو، أنيميشن، تسليم فيديو نهائي، ولا ملف APK. التطبيقات والألعاب والمنصات اللي بعملها بتتثبت على الشاشة الرئيسية وتشتغل زي أي تطبيق، وممكن تتحول لملف APK بـ PWABuilder. ولو طلب تطبيق أندرويد أصلي، بكتب لك مشروع كوتلن كامل وGitHub Actions يبني منه الـAPK — أنا نفسي مش بجمّع APK. وبالنسبة للبوتات: أنا بكتب الكود بس — مش بشغّل بوت تاني ولا بستضيفه."
    + "\n\nوأي حاجة تانية تسألني عنها عادي — مش لازم تكون في القايمة.";
}

export const MENU_RE = /^\s*(?:انت\s*)?(?:بتعرف|تعرف|بتقدر|تقدر)\s*(?:تعمل|تعملى|تعملي|تساعدني\s*في)\s*(?:ايه|إيه|أيه|ايوه)?\s*[؟!.،]*\s*$|^\s*(?:المميزات|الميزات|المنيو|القائمة|قائمة\s*المميزات|ساعدني\s*في\s*ايه|بتعمل\s*ايه|بتعمل\s*إيه)\s*[؟!.،]*\s*$/i;


// ---------------------------------------------------------------- قرآن: بحث وتفسير
const SURAH_NAMES = ["الفاتحة", "البقرة", "آل عمران", "النساء", "المائـدة", "الانعام", "الاعراف", "الانفال", "التوبة", "يونس", "هود", "يوسف", "الرعد", "ابراهيم", "الحجر", "النحل", "الاسراء", "الكهف", "مريم", "طه", "الانبياء", "الحج", "المؤمنون", "النور", "الفرقان", "الشعراء", "النمل", "القصص", "العنكبوت", "الروم", "لقمان", "السجدة", "الاحزاب", "سبا", "فاطر", "يسٓ", "الصافات", "صٓ", "الزمر", "غافر", "فصلت", "الشورى", "الزخرف", "الدخان", "الجاثية", "الاحقاف", "محمد", "الفتح", "الحجرات", "قٓ", "الذاريات", "الطور", "النجم", "القمر", "الرحمن", "الواقعة", "الحديد", "المجادلة", "الحشر", "الممتحنة", "الصف", "الجمعة", "المنافقون", "التغابن", "الطلاق", "التحريم", "الملك", "القلم", "الحاقة", "المعارج", "نوح", "الجن", "المزمل", "المدثر", "القيامة", "الانسان", "المرسلات", "النبا", "النازعات", "عبس", "التكوير", "الانفطار", "المطففين", "الانشقاق", "البروج", "الطارق", "الاعلى", "الغاشية", "الفجر", "البلد", "الشمس", "الليل", "الضحى", "الشرح", "التين", "العلق", "القدر", "البينة", "الزلزلة", "العاديات", "القارعة", "التكاثر", "العصر", "الهمزة", "الفيل", "قريش", "الماعون", "الكوثر", "الكافرون", "النصر", "المسد", "الاخلاص", "الفلق", "الناس"];

const QURAN_CACHE = "https://cache.internal/";
const BOOK_AR = { bukhari: "البخاري", muslim: "مسلم" };

function normAr(x) {
  return String(x || "").replace(/[\u0617-\u061A\u064B-\u0652\u0670\u06D6-\u06ED]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/[ىي]/g, "ي").replace(/[ةه]/g, "ه")
    .replace(/[^\u0621-\u064A0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

let QURAN_MEMO = null;
async function quranIndex(env) {
  if (QURAN_MEMO) return QURAN_MEMO;
  let txt = null;
  try {
    const hit = await caches.default.match(QURAN_CACHE + "quranflat");
    if (hit) txt = await hit.text();
  } catch (e) {}
  if (!txt) {
    txt = await env.STATE.get("quran:flat");
    if (txt) { try { await caches.default.put(QURAN_CACHE + "quranflat", new Response(txt, { headers: { "cache-control": "max-age=3600" } })); } catch (e) {} }
  }
  if (!txt) return null;
  try { QURAN_MEMO = JSON.parse(txt).map(([s, a, t]) => [s, a, t, normAr(t)]); } catch (e) { return null; }
  return QURAN_MEMO;
}

export async function searchQuran(env, query, limit = 4) {
  const idx = await quranIndex(env);
  if (!idx) return null;
  const words = normAr(query).split(" ").filter((w) => w.length >= 3).slice(0, 4);
  if (!words.length) return [];
  const hits = [];
  for (const [s, a, text, n] of idx) {
    if (words.every((w) => n.includes(w))) {
      hits.push({ surah: s, ayah: a, text });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

const FAMOUS = {
  "اية الكرسي": "2:255", "آية الكرسي": "2:255", "ايه الكرسي": "2:255",
  "خواتيم البقرة": "2:285", "المعوذتين": "113:1",
};

export function surahNumberFromText(t) {
  const n = normAr(t);
  let best = null, bestLen = 0;
  for (let i = 0; i < SURAH_NAMES.length; i++) {
    const nm = normAr(SURAH_NAMES[i]);
    if (nm.length < 3) continue;
    if (n.includes(nm) && nm.length > bestLen) { best = i + 1; bestLen = nm.length; }
  }
  return best;
}

export async function tafsirOf(env, ref) {
  const key = `tafsir:${ref}`;
  try {
    const cached = await env.STATE.get(key);
    if (cached) return { text: cached, cached: true };
  } catch (e) {}
  const r = await fetch(`https://api.alquran.cloud/v1/ayah/${ref}/ar.muyassar`);
  if (!r.ok) throw new Error(`tafsir ${r.status}`);
  const d = await r.json();
  const t = d?.data?.text;
  if (!t) throw new Error("tafsir: empty");
  try { await sput(env, key, t, { expirationTtl: 60 * 60 * 24 * 30 }); } catch (e) {}
  return { text: t, cached: false };
}




// ---------------------------------------------------------------- شرح مصطلح (قاموس محلي)
export const GLOSSARY = {
  "api": "API يعني «واجهة برمجة تطبيقات»: طريقة برنامج بيتكلم بيها مع برنامج تاني. زي الجرسون بينك وبين المطبخ: بتطلب منه حاجة وهو بيرجّعلك الرد.",
  "ai": "AI يعني الذكاء الاصطناعي: برامج بتعمل مهام كانت محتاجة عقل بشري زي الفهم والتلخيص والتوليد.",
  "llm": "LLM يعني موديل لغوي كبير: موديل اتدرّب على كميات نص ضخمة ويتوقع الكلمة اللي بعدها، فبقى يقدر يجاوب ويكتب.",
  "kv": "KV (Key-Value) تخزين بسيط: بتحط قيمة بمفتاح وترجّعها بالمفتاح، زي دفتر أسماء وأرقام.",
  "do": "Durable Object في Cloudflare: كائن عنده حالة ومخزن خاص بيه، بيشتغل كنسخة واحدة للكيان الواحد — مناسب للعدادات والذاكرة.",
  "webhook": "Webhook: لينك بيبعت عليه النظام التاني إشعار أوتوماتيك أول ما يحصل حدث، بدل ما تسأل كل شوية.",
  "token": "Token في الموديلات: أصغر وحدة نص (جزء من كلمة) والموديل بيحسب بيها التكلفة والحد الأقصى.",
  "prompt": "Prompt: التعليمات أو السؤال اللي بتبعته للموديل، وهو اللي بيحدد شكل الإجابة.",
  "rate limit": "Rate limit: حد لعدد الطلبات في وقت معين، ولو عدّيته بيرجع خطأ 429.",
  "cache": "Cache: تخزين مؤقت لنتيجة جاهزة عشان تترجع بسرعة بدل ما تتحسب تاني.",
};

// ---------------------------------------------------------------- أحاديث متحققة (من قاعدة البخاري ومسلم المحلية)
export const HADITHS = [
  { matn: "إنما الأعمال بالنيات، وإنما لكل امرئ ما نوى.", ref: "صحيح البخاري، حديث 1" },
  { matn: "لا يؤمن أحدكم حتى يحب لأخيه ما يحب لنفسه.", ref: "صحيح البخاري، حديث 13" },
  { matn: "من كان يؤمن بالله واليوم الآخر فليقل خيرًا أو ليصمت.", ref: "صحيح البخاري، حديث 5790" },
  { matn: "والكلمة الطيبة صدقة.", ref: "صحيح البخاري، حديث 2867" },
  { matn: "خيركم من تعلم القرآن وعلمه.", ref: "صحيح البخاري، حديث 4820" },
  { matn: "الطهور شطر الإيمان.", ref: "صحيح مسلم، حديث 223" },
  { matn: "الدين النصيحة.", ref: "صحيح مسلم، حديث 55" },
];

export async function getLastHadith(env, chatId) {
  return (await docGetVal(env, `lastHadith:${chatId}`)) || null;
}

export function dailyHadith(now = Date.now()) {
  const d = cairoParts(now);
  const seed = d.y * 1000 + d.mo * 40 + d.d;
  return HADITHS[seed % HADITHS.length];
}


export const QUOTES = [
  { t: "اللي بيتعلم ومبيطبقش، زي اللي حرث ومبذر", by: "مثل شعبي" },
  { t: "ما حك جلدك مثل ظفرك", by: "مثل عربي" },
  { t: "من جد وجد، ومن زرع حصد", by: "مثل عربي" },
  { t: "الصبر مفتاح الفرج", by: "مثل عربي" },
  { t: "العلم في الصغر كالنقش على الحجر", by: "مثل عربي" },
  { t: "خير الكلام ما قل ودل", by: "مثل عربي" },
  { t: "الوقت من ذهب", by: "مثل عربي" },
  { t: "اطلبوا العلم من المهد إلى اللحد", by: "قول مأثور" },
];
// ---------------------------------------------------------------- سؤال اليوم
export const QUESTIONS = [
  { q: "إيه أطول سورة في القرآن؟", a: "سورة البقرة.", note: "٢٨٦ آية، وهي أول سورة بعد الفاتحة في المصحف." },
  { q: "كام عدد أركان الإسلام؟", a: "خمسة.", note: "الشهادتان، والصلاة، والزكاة، وصوم رمضان، والحج." },
  { q: "إيه عاصمة اليابان؟", a: "طوكيو." },
  { q: "مين أول من آمن بالنبي ﷺ من الرجال؟", a: "أبو بكر الصديق رضي الله عنه.", note: "ومن النساء خديجة، ومن الصبيان علي بن أبي طالب." },
  { q: "إيه أطول نهر في العالم؟", a: "النيل.", note: "والأمازون أقرب منافس، والخلاف قائم على طريقة القياس." },
  { q: "إيه عدد سور القرآن الكريم؟", a: "١١٤ سورة." },
  { q: "إيه وحدة قياس شدة التيار الكهربي؟", a: "الأمبير." },
  { q: "مين اللي لقّب بالصديق؟", a: "أبو بكر بن أبي قحافة رضي الله عنه." },
  { q: "إيه عاصمة أستراليا؟", a: "كانبرا.", note: "مش سيدني ولا ملبورن." },
  { q: "إيه أطول سلسلة جبال في العالم؟", a: "جبال الأنديز." },
  { q: "إيه عدد أيام السنة الميلادية في السنوات الكبيسة؟", a: "٣٦٦ يوم." },
  { q: "إيه اسم الكتاب اللي نزل على موسى عليه السلام؟", a: "التوراة." },
  { q: "إيه الغاز اللي النباتات بتاخده من الجو؟", a: "ثاني أكسيد الكربون." },
  { q: "إيه أسرع حيوان بري؟", a: "الفهد.", note: "بيقدر يوصل لـ١٠٠ كم/س تقريبًا." },
];

export function dailyQuestion(now = Date.now()) {
  const d = cairoParts(now);
  const seed = d.y * 1000 + d.mo * 40 + d.d;
  return { i: seed % QUESTIONS.length, ...QUESTIONS[seed % QUESTIONS.length] };
}
// ---------------------------------------------------------------- أذكار بعد الصلاة (محلي)
export const AFTER_SALAH = [
  "أستغفر الله، أستغفر الله، أستغفر الله. (٣ مرات)",
  "اللهم أنت السلام ومنك السلام، تباركت يا ذا الجلال والإكرام.",
  "لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير، اللهم لا مانع لما أعطيت ولا معطي لما منعت ولا ينفع ذا الجد منك الجد.",
  "سبحان الله (٣٣)، الحمد لله (٣٣)، الله أكبر (٣٣)، ثم: لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير.",
  "آية الكرسي: ﴿اللَّهُ لَا إِلَٰهَ إِلَّا هُوَ الْحَيُّ الْقَيُّومُ...﴾ (البقرة ٢٥٥).",
];
// ---------------------------------------------------------------- أذكار
export async function adhkar(kind) {
  const map = { "الصباح": "27", "المساء": "27", "النوم": "28", "الاستيقاظ": "28" };
  const id = map[kind] || "27";
  const r = await fetch(`https://www.hisnmuslim.com/api/ar/${id}.json`);
  if (!r.ok) throw new Error(`adhkar ${r.status}`);
  const d = await r.json();
  const arr = d[Object.keys(d)[0]] || [];
  return arr.slice(0, 6).map((x) => String(x.ARABIC_TEXT || "").replace(/\n+/g, " ").trim()).filter(Boolean);
}

// ---------------------------------------------------------------- امتحان (٥ أسئلة)
export async function startQuiz(env, chatId, topic, ask) {
  const qs = await makeQuiz(env, topic);
  if (!qs || qs.length < 3) return false;
  await docSetVal(env, `quiz:${chatId}`, { topic, i: 0, score: 0, qs });
  await ask(`امتحان ${topic} — ٥ أسئلة، واحدة واحدة. جاوب وأنا أصحح.\n\nس١: ${qs[0].q}`);
  return true;
}

async function makeQuiz(env, topic) {
  try {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: env.GROQ_MODEL_2 || "openai/gpt-oss-120b",
        messages: [{ role: "user", content: `اعمل ٥ أسئلة قصيرة عن «${topic}» تكون إجاباتها قصيرة ومحددة. رجّع JSON بس: {"q":[{"q":"السؤال","a":"الإجابة الصحيحة"}]}` }],
        max_completion_tokens: 700,
      }),
    });
    const d = await r.json();
    const txt = (d?.choices?.[0]?.message?.content || "");
    const m = txt.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : txt);
    return (obj.q || []).filter((x) => x && x.q && x.a).slice(0, 5);
  } catch (e) { return null; }
}

export async function answerQuiz(env, chatId, answer, ask) {
  const st = await docGetVal(env, `quiz:${chatId}`);
  if (!st) return false;
  const cur = st.qs[st.i];
  if (!cur) { await env.STATE.delete(`quiz:${chatId}`); return false; }
  let ok = false, note = "";
  try {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: env.GROQ_MODEL_2 || "openai/gpt-oss-120b",
        messages: [{ role: "user", content: `سؤال: ${cur.q}\nالإجابة الصحيحة: ${cur.a}\nإجابة المستخدم: ${answer}\nهل إجابته صح؟ رجّع JSON بس: {"ok":true|false,"note":"تصحيح قصير في سطر"}` }],
        max_completion_tokens: 200,
      }),
    });
    const d = await r.json();
    const txt = d?.choices?.[0]?.message?.content || "";
    const m = txt.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : txt);
    ok = !!obj.ok; note = String(obj.note || "").slice(0, 160);
  } catch (e) { ok = false; note = ""; }
  if (ok) st.score++;
  st.i++;
  if (st.i >= st.qs.length) {
    await env.STATE.delete(`quiz:${chatId}`);
    await ask(`${ok ? "صح ✅" : "غلط ❌"} ${note}\n\nخلص الامتحان: ${st.score}/${st.qs.length}.`);
  } else {
    await docSetVal(env, `quiz:${chatId}`, st);
    await ask(`${ok ? "صح ✅" : "غلط ❌"} ${note}\n\nس${st.i + 1}: ${st.qs[st.i].q}`);
  }
  return true;
}

// ---------------------------------------------------------------- أدوات سريعة (حساب محلي)
export function countText(t) {
  const s = String(t || "").trim();
  const words = s.split(/\s+/).filter(Boolean).length;
  const chars = s.replace(/\s/g, "").length;
  return { words, chars, charsWithSpaces: s.length, lines: s.split("\n").length };
}

export function ageOrDate(t) {
  const s = String(t || "");
  const m = s.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  if (isNaN(d.getTime())) return null;
  const now = Date.now();
  const diff = Math.abs(now - d.getTime());
  const days = Math.floor(diff / 86400000);
  const years = Math.floor(days / 365.25);
  const months = Math.floor((days % 365.25) / 30.44);
  return { date: `${m[1]}/${m[2]}/${m[3]}`, years, months, days, weekday: new Intl.DateTimeFormat("ar-EG", { weekday: "long", timeZone: "Africa/Cairo" }).format(d) };
}

export function convertUnits(t) {
  const m = String(t || "").match(/(\d+(?:[.,]\d+)?)\s*(كيلو|كجم|كم|كيلومتر|متر|سم|ميل|باوند|رطل|كيلوجرام|جرام|لتر|جالون|فهرنهايت|مئوية|°c|°f)/i);
  if (!m) return null;
  const v = parseFloat(m[1].replace(",", "."));
  const u = m[2].toLowerCase();
  const out = (x, unit) => `${Math.round(x * 100) / 100} ${unit}`;
  if (/(كيلو|كجم|كيلوجرام)/.test(u)) return `${v} كيلوجرام = ${out(v * 2.20462, "باوند")}`;
  if (/(كم|كيلومتر)/.test(u)) return `${v} كيلومتر = ${out(v * 0.621371, "ميل")} = ${out(v * 1000, "متر")}`;
  if (/ميل/.test(u)) return `${v} ميل = ${out(v * 1.60934, "كيلومتر")}`;
  if (/(باوند|رطل)/.test(u)) return `${v} باوند = ${out(v * 0.453592, "كيلوجرام")}`;
  if (/متر/.test(u)) return `${v} متر = ${out(v * 3.28084, "قدم")}`;
  if (/سم/.test(u)) return `${v} سم = ${out(v / 2.54, "بوصة")}`;
  if (/جرام/.test(u)) return `${v} جرام = ${out(v / 1000, "كيلوجرام")}`;
  if (/لتر/.test(u)) return `${v} لتر = ${out(v * 0.264172, "جالون")}`;
  if (/جالون/.test(u)) return `${v} جالون = ${out(v * 3.78541, "لتر")}`;
  if (/(فهرنهايت|°f|\bf\b)/.test(u)) return `${v} فهرنهايت = ${out((v - 32) * 5 / 9, "درجة مئوية")}`;
  if (/(مئوية|°c|\bc\b)/.test(u)) return `${v} مئوية = ${out(v * 9 / 5 + 32, "فهرنهايت")}`;
  return null;
}

// ---------------------------------------------------------------- كارت آية (نصي منسق)
export async function ayahCard(env, ref) {
  const idx = await quranIndex(env);
  if (!idx) return null;
  const [sn, an] = ref.split(":").map(Number);
  const row = idx.find((r) => r[0] === sn && r[1] === an);
  if (!row) return null;
  const name = SURAH_NAMES[sn - 1] || "";
  const line = "─".repeat(26);
  return `╭${line}╮\n\n   «${row[2]}»\n\n   سورة ${name} — آية ${an}\n\n╰${line}╯`;
}

// ---------------------------------------------------------------- عملات
const CUR = { "دولار": "USD", "يورو": "EUR", "ريال": "SAR", "درهم": "AED", "جنيه": "EGP", "استرليني": "GBP", "إسترليني": "GBP", "ليرة": "TRY", "دينار": "KWD", "ين": "JPY", "فرنك": "CHF" };

export async function fxConvert(env, amount, fromName, toName) {
  const from = CUR[fromName] || "USD";
  const to = CUR[toName] || "EGP";
  let rates = null;
  try {
    const cached = await docGetVal(env, "fx:EGP");
    if (cached && cached.at > Date.now() - 3600000) rates = cached.rates;
  } catch (e) {}
  if (!rates) {
    const r = await fetch("https://open.er-api.com/v6/latest/EGP");
    const d = await r.json();
    if (!d || d.result !== "success") throw new Error("fx failed");
    rates = d.rates;
    try { await docSetVal(env, "fx:EGP", { at: Date.now(), rates }); } catch (e) {}
  }
  const inEgp = amount / (rates[from] || 1);
  const out = inEgp * (rates[to] || 1);
  return `${amount} ${fromName} = ${Math.round(out * 100) / 100} ${toName} (سعر الصرف لحظة الطلب)`;
}

export function durationBetween(a, b) {
  const d1 = a.getTime(), d2 = b.getTime();
  const days = Math.round(Math.abs(d2 - d1) / 86400000);
  return days;
}

// ---------------------------------------------------------------- حالة المستخدم في Durable Object (سريع)
export class UserDoc {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/get") {
      const doc = (await this.state.storage.get("doc")) || null;
      return new Response(JSON.stringify({ doc }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/put") {
      const body = await request.json();
      await this.state.storage.put("doc", body);
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/patch") {
      const patch = await request.json();
      const doc = (await this.state.storage.get("doc")) || {};
      const next = { ...doc, ...patch };
      await this.state.storage.put("doc", next);
      return new Response(JSON.stringify({ ok: true, doc: next }), { headers: { "content-type": "application/json" } });
    }
    return new Response("ok");
  }
}

// ---------------------------------------------------------------- تسميع القرآن
function normWords(t) {
  return normAr(t).split(" ").filter(Boolean);
}

function overlap(a, b) {
  const A = normWords(a), B = normWords(b);
  if (!A.length || !B.length) return 0;
  const setB = new Set(B);
  const hit = A.filter((w) => setB.has(w)).length;
  // نسبة تغطية النص المطلوب (مش طول إجابة المستخدم) عشان الإجابة الكاملة تتحسب صح
  return hit / B.length;
}

export async function startHifz(env, chatId, surahName, send) {
  const sn = surahNumberFromText(surahName) || Number(surahName) || 67;
  const idx = await quranIndex(env);
  if (!idx) { await send("قاعدة القرآن مش محمّلة، جرّب تاني."); return true; }
  const ayat = idx.filter((r) => r[0] === sn);
  if (!ayat.length) { await send("مش لاقي السورة دي."); return true; }
  const pick = ayat[Math.floor(Math.random() * ayat.length)];
  const words = pick[2].split(" ");
  const cut = Math.max(2, Math.floor(words.length / 2));
  const shown = words.slice(0, cut).join(" ");
  await docSetVal(env, `hifz:${chatId}`, { sn, ayah: pick[1], full: pick[2], shown, at: Date.now() });
  await send(`تسميع سورة ${SURAH_NAMES[sn - 1]} — آية ${pick[1]}:\n\n«${shown} …»\n\nكمّل الآية.`);
  return true;
}

export async function answerHifz(env, chatId, answer, send) {
  const st = await docGetVal(env, `hifz:${chatId}`);
  if (!st) return false;
  const words = st.full.split(" ");
  const cut = Math.max(2, Math.floor(words.length / 2));
  const rest = words.slice(cut).join(" ");
  const score = overlap(answer, rest);
  await env.STATE.delete(`hifz:${chatId}`);
  const ok = score >= 0.6;
  // نسجل النتيجة للمراجعة المتباعدة
  try {
    const key = `srs:${chatId}`;
    const list = (await docGetVal(env, key)) || [];
    list.push({ type: "ayah", ref: `${st.sn}:${st.ayah}`, ok, at: Date.now(), due: Date.now() + (ok ? 3 : 1) * 86400000 });
    await docSetVal(env, key, list.slice(-200));
  } catch (e) {}
  await send(`${ok ? "صح ✅" : "مش دقيق ❌"}\nالآية كاملة: «${st.full}»\n(سورة ${SURAH_NAMES[st.sn - 1]} — آية ${st.ayah})`
    + (ok ? "" : "\n\nهتراجعها بكرة في المراجعة."));
  return true;
}


// قاعدة الأحاديث (نسخة محلية للميزات)
let HADITH_MEMO_F = null;
async function hadithIndexLocal(env) {
  if (HADITH_MEMO_F) return HADITH_MEMO_F;
  const load = async (book) => {
    try {
      const key = `hadith:${book}`;
      let txt = null;
      try {
        const hit = await caches.default.match(`https://cache.internal/${book}-hadith`);
        if (hit) txt = await hit.text();
      } catch (e) {}
      if (!txt) {
        txt = await env.STATE.get(key);
        if (txt) { try { await caches.default.put(`https://cache.internal/${book}-hadith`, new Response(txt, { headers: { "cache-control": "max-age=3600" } })); } catch (e) {} }
      }
      return txt ? JSON.parse(txt) : [];
    } catch (e) { return []; }
  };
  const [b, m] = await Promise.all([load("bukhari"), load("muslim")]);
  HADITH_MEMO_F = [...b, ...m];
  return HADITH_MEMO_F;
}

// ---------------------------------------------------------------- تسميع حديث
export async function startHadithQuiz(env, chatId, send) {
  const idx = await hadithIndexLocal(env);
  if (!idx || !idx.length) { await send("قاعدة الأحاديث مش محمّلة."); return true; }
  const pick = idx[Math.floor(Math.random() * idx.length)];
  const words = pick.s.split(" ").slice(0, 40);
  const cut = Math.max(3, Math.floor(words.length / 3));
  await docSetVal(env, `hq:${chatId}`, { book: pick.b, n: pick.n, s: pick.s, shown: words.slice(0, cut).join(" ") });
  await send(`تسميع حديث من ${BOOK_AR[pick.b] || pick.b}:\n\n«${words.slice(0, cut).join(" ")} …»\n\nكمّل الحديث.`);
  return true;
}

export async function answerHadithQuiz(env, chatId, answer, send) {
  const st = await docGetVal(env, `hq:${chatId}`);
  if (!st) return false;
  const score = overlap(answer, st.s);
  await env.STATE.delete(`hq:${chatId}`);
  const ok = score >= 0.5;
  await send(`${ok ? "قريب جدًا ✅" : "مش مطابق ❌"} — الحديث في ${BOOK_AR[st.book] || st.book} رقم ${st.n}.\nنصه (بداية): «${st.s.slice(0, 300)}…»`);
  return true;
}

// ---------------------------------------------------------------- ورد يومي
export async function wirdStatus(env, chatId, send) {
  const w = (await docGetVal(env, `wird:${chatId}`)) || { sn: 67, perDay: 5 };
  const today = cairoDayStr();
  const done = (w.done && w.done[today]) || 0;
  const idx = await quranIndex(env);
  const ayat = idx ? idx.filter((r) => r[0] === w.sn) : [];
  const nextAyah = Math.min(done + 1, ayat.length || 1);
  const verse = ayat.find((r) => r[1] === nextAyah);
  await send(`وردك النهاردة: ${done}/${w.perDay} آية من سورة ${SURAH_NAMES[w.sn - 1] || w.sn}.\n`
    + (verse ? `الآية الجاية (${nextAyah}): «${verse[2].slice(0, 200)}»\n\nلما تخلص قول «خلصت الورد».` : "خلصت السورة، قولي سورة تانية."));
  return true;
}

export async function wirdDone(env, chatId, send) {
  const w = (await docGetVal(env, `wird:${chatId}`)) || { sn: 67, perDay: 5 };
  const today = cairoDayStr();
  w.done = w.done || {};
  w.done[today] = (w.done[today] || 0) + 1;
  await docSetVal(env, `wird:${chatId}`, w);
  await send(`تمام ✅ وردك بقى ${w.done[today]}/${w.perDay} النهاردة.`);
  return true;
}

// ---------------------------------------------------------------- لغات
const LANGS = { "انجليزي": "الإنجليزية", "إنجليزي": "الإنجليزية", "english": "الإنجليزية", "فرنساوي": "الفرنسية", "فرنسي": "الفرنسية", "ألماني": "الألمانية", "تركي": "التركية", "اسباني": "الإسبانية", "إسباني": "الإسبانية" };

export async function langLesson(env, chatId, send) {
  const st = (await docGetVal(env, `lang:${chatId}`)) || { name: "الإنجليزية", level: "مبتدئ", day: 0 };
  const today = cairoDayStr();
  if (st.wordsDay !== today) {
    const words = await makeWords(env, st.name, st.level);
    st.words = words; st.wordsDay = today; st.day = (st.day || 0) + 1;
    await docSetVal(env, `lang:${chatId}`, st);
  }
  const list = (st.words || []).map((w, i) => `${i + 1}. ${w.en} — ${w.ar} (${w.pron})`).join("\n");
  await send(`درس ${st.name} — يوم ${st.day} (${st.level}):\n\n${list}\n\nقول «اختبرني في الكلمات» لما تحب أختبرك.`);
  return true;
}

async function makeWords(env, langName, level) {
  // جوجل الأول (جودة أعلى)، وبعده جرو
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
        input: [{ type: "user_input", content: [{ type: "text", text: `اعمل ٥ كلمات ${langName} لمستوى ${level} مفيدة للمبتدئ. رجّع JSON بس: {"w":[{"en":"word","ar":"المعنى بالعربي","pron":"النطق التقريبي بالعربي"}]}` }] }],
        generation_config: { max_output_tokens: 500 },
      }),
    });
    const dj = await r.json();
    let txt = "";
    for (const step of dj.steps || []) if (step.type === "model_output") for (const c of step.content || []) if (c.type === "text") txt += c.text;
    const mj = txt.match(/\{[\s\S]*\}/);
    if (mj) {
      const obj = JSON.parse(mj[0]);
      const words = (obj.w || []).slice(0, 5).map((x) => ({ en: String(x.en || ""), ar: String(x.ar || ""), pron: String(x.pron || "") })).filter((x) => x.en);
      if (words.length) return words;
    }
  } catch (e) { /* نكمل على جرو */ }
  try {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: env.GROQ_MODEL_2 || "openai/gpt-oss-120b",
        messages: [{ role: "user", content: `اعمل ٥ كلمات ${langName} لمستوى ${level} مفيدة للمبتدئ. رجّع JSON بس: {"w":[{"en":"word","ar":"المعنى بالعربي","pron":"النطق التقريبي بالعربي"}]}` }],
        max_completion_tokens: 600,
      }),
    });
    const d = await r.json();
    const txt = d?.choices?.[0]?.message?.content || "";
    const m = txt.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : txt);
    return (obj.w || []).slice(0, 5).map((x) => ({ en: String(x.en || ""), ar: String(x.ar || ""), pron: String(x.pron || "") }));
  } catch (e) { return []; }
}

// ---------------------------------------------------------------- اختبار الكلمات
export async function startWordQuiz(env, chatId, send) {
  const st = (await docGetVal(env, `lang:${chatId}`)) || {};
  const words = st.words || [];
  if (!words.length) { await send("مفيش كلمات محفوظة لسه. قول «كلمات النهاردة» الأول."); return true; }
  const i = Math.floor(Math.random() * words.length);
  const w = words[i];
  await docSetVal(env, `wq:${chatId}`, { i, w });
  await send(`اختبرك: يعني إيه «${w.en}»؟ (${st.name || "الإنجليزية"})`);
  return true;
}


export async function answerLevel(env, chatId, answer, send) {
  const st = await docGetVal(env, `lvl:${chatId}`);
  if (!st || !st.pick) return false;
  const words = String(answer || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return false;
  const cur = st.pick[st.i];
  const ok = overlap(answer, cur.ar) >= 0.4 || normAr(answer).includes(normAr(cur.ar)) || normAr(cur.ar).includes(normAr(answer));
  st.score = (st.score || 0) + (ok ? 1 : 0);
  st.i = (st.i || 0) + 1;
  if (st.i < st.pick.length) {
    await docSetVal(env, `lvl:${chatId}`, st);
    await send(`${ok ? "صح ✅" : "غلط ❌"} «${cur.en}» = ${cur.ar}\n\nس${st.i + 1}: يعني إيه «${st.pick[st.i].en}»؟`);
    return true;
  }
  await docDelVal(env, `lvl:${chatId}`);
  const lvl = st.score >= 3 ? "متقدم" : st.score === 2 ? "متوسط" : "مبتدئ";
  await send(`خلصت: ${st.score}/3 — مستواك ${lvl}. ${st.score >= 3 ? "نكمل على مستوى أعلى بكرة 💪" : st.score === 2 ? "كمان شوية ونبقى متقدمين." : "هنراجع الكلمات دي بكرة ونبني من هنا."}`);
  return true;
}

export async function answerWordQuiz(env, chatId, answer, send) {
  const st = await docGetVal(env, `wq:${chatId}`);
  if (!st) return false;
  // إجابة كلمة واحدة أو كلمتين بس — غير كده دي رسالة تانية مش إجابة
  const words = String(answer || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) return false;
  await docDelVal(env, `wq:${chatId}`);
  const ok = overlap(answer, st.w.ar) >= 0.4 || normAr(answer).includes(normAr(st.w.ar)) || normAr(st.w.ar).includes(normAr(answer));
  await send(`${ok ? "صح ✅" : "غلط ❌"} «${st.w.en}» = ${st.w.ar} (${st.w.pron})`);
  return true;
}

// ---------------------------------------------------------------- عادة يومية
export async function habitAction(env, chatId, t, send) {
  const m = t.match(/^\s*(?:تتبع|تابع|سجل)\s*(?:عادة|عاده)\s*(.{2,40})$/i);
  if (m) {
    const name = m[1].trim();
    const st = (await docGetVal(env, `habit:${chatId}`)) || { name, days: [], streak: 0 };
    st.name = name;
    await docSetVal(env, `habit:${chatId}`, st);
    await send(`تمام، هتابع عادة «${name}». كل يوم تعملها قول «عملت العادة» وأنا أحسب السلسلة.`);
    return true;
  }
  if (/^\s*(عملت العادة|خلصت العادة|عملتها النهاردة)\s*[؟!.،]*\s*$/i.test(t)) {
    const st = (await docGetVal(env, `habit:${chatId}`)) || null;
    if (!st) { await send("مفيش عادة متسجلة. قول «تتبع عادة …» الأول."); return true; }
    const today = cairoDayStr();
    st.days = st.days || [];
    if (!st.days.includes(today)) {
      st.days.push(today);
      const y = cairoDayStr(Date.now() - 86400000);
      st.streak = st.days.includes(y) ? (st.streak || 0) + 1 : 1;
      await docSetVal(env, `habit:${chatId}`, st);
    }
    await send(`تمام ✅ «${st.name}» — سلسلتك ${st.streak} يوم، ومجموع ${st.days.length} يوم.`);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- تذكير متكرر
export async function recurringReminder(env, chatId, t, send) {
  const m = t.match(/^\s*كل\s+(السبت|سبت|الاحد|الأحد|احد|أحد|الاتنين|الاثنين|اتنين|اثنين|الثلاث|ثلاث|الاربع|الأربع|اربع|أربع|الخميس|خميس|الجمعة|الجمعه|جمعة|جمعه)\s*(?:الساعة\s*)?(\d{1,2})?\s*(الصبح|العصر|بالليل|الظهر)?\s*(?:فكرني|ذكرني)?\s*(.{0,60})$/i);
  if (!m) return false;
  const wdMap = { "السبت": 6, "سبت": 6, "الاحد": 0, "الأحد": 0, "احد": 0, "أحد": 0, "الاتنين": 1, "الاثنين": 1, "اتنين": 1, "اثنين": 1, "الثلاث": 2, "ثلاث": 2, "الاربع": 3, "الأربع": 3, "اربع": 3, "أربع": 3, "الخميس": 4, "خميس": 4, "الجمعة": 5, "الجمعه": 5, "جمعة": 5, "جمعه": 5 };
  const wd = wdMap[m[1]];
  let hour = m[2] ? Number(m[2]) : 9;
  if (/(العصر)/.test(m[3] || "") && hour < 12) hour += 12;
  if (/(بالليل)/.test(m[3] || "") && hour < 12) hour += 12;
  const what = (m[4] || "تذكير").trim();
  const key = `rrem:${chatId}`;
  const rec = { wd, hour, what, at: Date.now() };
  const res = await docStore(env, key, (cur) => (Array.isArray(cur) ? cur : []).slice(-19).concat([rec]));
  const saved = res.ok;
  if (!saved) {
    await send("مش قادر أسجل التذكير المتكرر دلوقتي (مشكلة في التخزين). جرّب تاني بعد شوية.");
    return true;
  }
  const dayName = m[1];
  await send(`تمام، هفكرك كل ${dayName} الساعة ${hour} — ${what}.`);
  return true;
}
// worker/appapi.js — واجهة تطبيق الويب القابل للتثبيت (PWA) فوق نفس البوت ونفس الباك-إند.
// مفيش أي نسخة تانية من الذكاء: كل رسالة بتعدّي على handleMessage نفسها (نفس الذاكرة،
// نفس الموديلات، نفس القواعد الدينية، نفس الميزات والتذكيرات والاشتراك).
// طريقة الشغل: بنشغّل handleMessage على نسخة env فيها __CAP، وكل نداء تليجرام بيتسجل
// هناك بدل ما يتبعت، وبعدين بنرجّعها للتطبيق كرسايل.

import { SHELL, HERO } from "./appshell.js";
import { ICONS, FONT_WOFF2 } from "./app-icons.js";

const VERSION = "2026-12-16.2";
const BUILD = (() => { let h = 5381; for (let i = 0; i < SHELL.length; i++) h = ((h * 33) ^ SHELL.charCodeAt(i)) >>> 0; return h.toString(36); })();
const MAX_MEDIA = 8 * 1024 * 1024;

function j(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function png(b64) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bin, {
    headers: { "content-type": "image/png", "cache-control": "public, max-age=604800, immutable" },
  });
}

async function realKey(env) {
  const fromEnv = String(env.APP_KEY || "").trim();
  if (fromEnv) return fromEnv;
  try { return String((await env.STATE.get("appkey")) || "").trim(); } catch { return ""; }
}

async function authed(request, env, url) {
  const k = String(request.headers.get("x-app-key") || url.searchParams.get("k") || "").trim();
  const real = await realKey(env);
  return !!(real && k && k === real);
}

function sugOf(kb) {
  const rows = (kb && kb.inline_keyboard) || [];
  const out = [];
  for (const row of rows) for (const b of row || []) {
    if (b && b.text) out.push({ text: String(b.text).replace(/^[✅\s]+/, "").trim() || String(b.text), data: b.callback_data || "" });
  }
  return out.slice(0, 6);
}

function reduceCap(cap) {
  const out = [];
  const byId = {};
  let n = 1;
  for (const c of cap) {
    if (!c || !c.method) continue;
    const p = c.payload || {};
    if (c.method === "sendMessage") {
      const id = p.message_id || `m${n++}`;
      const item = { id, text: p.text || "", html: p.text || "", suggestions: sugOf(p.reply_markup), t: Date.now() };
      out.push(item);
      byId[id] = item;
    } else if (c.method === "editMessageText") {
      const it = byId[p.message_id];
      if (it && !it.deleted) {
        if (p.text) { it.text = p.text; it.html = p.text; }
        const s = sugOf(p.reply_markup);
        if (s.length) it.suggestions = s;
      } else {
        const item = { id: p.message_id || `m${n++}`, text: p.text || "", html: p.text || "", suggestions: sugOf(p.reply_markup), t: Date.now() };
        out.push(item);
        byId[item.id] = item;
      }
    } else if (c.method === "deleteMessage") {
      const it = byId[p.message_id];
      if (it) it.deleted = true;
    } else if (c.method === "sendVoice" || c.method === "sendAudio") {
      out.push({ id: `v${n++}`, text: "", audio: p.__b64 || "", mime: p.__mime || "audio/mpeg", t: Date.now() });
    }
  }
  return out.filter((x) => {
    if (x.deleted || x.audio) return !x.deleted;
    const t = String(x.text || "").trim();
    return t && t !== "…" && t !== "...";
  });
}

const PLANS = (env) => {
  const defs = [
    ["PLAN_30", 30],
    ["PLAN_90", 90],
    ["PLAN_180", 180],
    ["PLAN_365", 365],
  ];
  const plans = [];
  for (const [pre, d] of defs) {
    const price = Number(env[`${pre}_PRICE`] || 0);
    if (!price) continue;
    plans.push({ days: Number(env[`${pre}_DAYS`] || d), price, was: Number(env[`${pre}_WAS`] || 0) || null });
  }
  return { plans, vcash: String(env.VODAFONE_CASH_NUMBER || ""), support: String(env.SUPPORT_CONTACT || ""), price: Number(env.PRICE_EGP || 0) || null };
};

async function ownerOf(env) {
  return String(env.OWNER_CHAT_ID || (await env.STATE.get("owner")) || "");
}

/** بيبني رسالة تليجرام مزيّفة من طلب التطبيق — نفس الشكل اللي handleMessage متوقعها */
function buildMsg(owner, body) {
  const msg = {
    message_id: (Date.now() % 1000000) + Math.floor(Math.random() * 1000),
    chat: { id: owner },
    from: { id: Number(owner) || owner, first_name: "إبراهيم", username: "ibrahim" },
  };
  let text = String(body.text || "").slice(0, 4000);
  const mode = String(body.mode || "");
  if (mode === "explain" && text) {
    text += "\n\n[وضع الشرح: اشرح بالتفصيل خطوة خطوة بعناوين قصيرة. لو السؤال ديني: الدليل من القرآن أو الحديث الصحيح بس، والتفسير من الميسر، وممنوع تأليف أي حديث أو حكم.]";
  }
  if (mode === "task" && text) {
    text += "\n\n[وضع المهمة: قسّم المطلوب لخطوات مرقّمة وقول أول خطوة عملية النهاردة. متطولش في المقدمات، ولو ناقصك تفصيل اسأل سؤال واحد بس.]";
  }
  const media = body.media;
  let tooBig = false;
  if (media && media.b64) {
    const size = Math.round(String(media.b64).length * 3 / 4);
    if (size > MAX_MEDIA) tooBig = true;
    else {
      const mime = String(media.mime || "application/octet-stream");
      const file = { file_id: "WEB", file_size: size, mime_type: mime, __b64: String(media.b64) };
      if (mime.startsWith("image/")) msg.photo = [{ file_id: "WEB", width: 1024, height: 1024, mime_type: mime, file_size: size, __b64: file.__b64 }];
      else if (mime.startsWith("audio/")) msg.voice = file;
      else msg.document = file;
      if (text) msg.text = text;
      else msg.caption = String(media.name || "");
    }
  } else if (text) {
    msg.text = text;
  }
  return { msg, tooBig, text };
}

async function chatRoute(request, env, deps) {
  let body = {};
  try { body = await request.json(); } catch { return j({ error: "bad json" }, 400); }
  const owner = await ownerOf(env);
  if (!owner) return j({ error: "no owner" }, 500);
  const { msg, tooBig, text } = buildMsg(owner, body);
  if (tooBig) return j({ error: "الملف أكبر من ٨ ميجا. ابعته أصغر." }, 413);
  if (!text && !body.media) return j({ error: "empty" }, 400);

  const t0 = Date.now();
  const cap = [];
  const env2 = { ...env, __CAP: cap, __CAP_ID: 1 };
  const enc = new TextEncoder();
  let closed = false;
  let lastPush = 0;

  const stream = new ReadableStream({
    async start(controller) {
      const write = (obj) => {
        if (closed) return;
        try { controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { closed = true; }
      };
      write({ t: "start", v: VERSION });
      env2.__ONPARTIAL = (partial) => {
        const now = Date.now();
        if (now - lastPush < 220) return;
        lastPush = now;
        write({ t: "p", text: String(partial || "") });
      };
      try {
        await deps.handleMessage(env2, msg);
      } catch (e) {
        write({ t: "e", message: "معلش، حصلت مشكلة في الرد. جرّب تبعت تاني." });
      }
      const messages = reduceCap(cap);
      write({ t: "m", messages, ms: Date.now() - t0 });
      write({ t: "done" });
      closed = true;
      try { controller.close(); } catch {}
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    },
  });
}

async function callbackRoute(request, env) {
  let body = {};
  try { body = await request.json(); } catch { return j({ messages: [] }); }
  const data = String(body.data || "");
  const owner = await ownerOf(env);
  const labels = { auto: "تلقائي (حسب السؤال)", fast: "سريع", strong: "أقوى", balanced: "متوازن", groq1: "بديل ١", groq2: "بديل ٢" };
  if (data.startsWith("model:")) {
    const pref = data.slice(6);
    if (labels[pref]) {
      try { await env.STATE.put(`model:${owner}`, pref); } catch {}
      const lbl = labels[pref];
      return j({ messages: [{ text: `تم ✅ الموديل بقى: ${lbl}`, html: `تم ✅ الموديل بقى: <b>${lbl}</b>`, suggestions: [] }] });
    }
  }
  return j({ messages: [] });
}

async function historyRoute(env, deps) {
  const owner = await ownerOf(env);
  const out = [];
  try {
    let st = {};
    try { if (deps && deps.docGet) st = (await deps.docGet(env, owner)) || {}; } catch {}
    if (!Array.isArray(st.turns) || !st.turns.length) {
      st = (await env.STATE.get(`chat:${owner}`, "json")) || st || {};
    }
    for (const t of (st.turns || []).slice(-8)) {
      const who = Array.isArray(t) ? t[0] : "";
      const what = Array.isArray(t) ? t[1] : "";
      if (!what) continue;
      out.push({ r: /إبراهيم|المستخدم/.test(who) ? "u" : "b", text: String(what).slice(0, 900) });
    }
  } catch {}
  return j({ messages: out });
}

const SW = `const C = "alnisr-app-${BUILD}";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const ks = await caches.keys();
    await Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
const keep = (k, r) => { if (r && r.ok) caches.open(C).then((c) => c.put(k, r)).catch(() => {}); };
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (e.request.method !== "GET") return;
  if (u.pathname.indexOf("/app/api/") === 0) return;
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).then((r) => { if (r.ok) keep("/app", r.clone()); return r; }).catch(() => caches.match("/app")));
    return;
  }
  if (u.pathname.indexOf("/app/") === 0) {
    e.respondWith(fetch(e.request).then((r) => { keep(e.request, r.clone()); return r; }).catch(() => caches.match(e.request)));
  }
});`;

/**
 * بيرجّع Response لو الطلب بتاع التطبيق، أو null لو مش بتاعه.
 * deps: { handleMessage }
 */

// ---------------------------------------------------------------- صور النسر
const EAGLE_NAMES = [
  "eagle-01.jpg","eagle-02.jpg","eagle-03.jpg","eagle-04.jpg","eagle-05.jpg","eagle-06.jpg",
  "eagle-07.jpg","eagle-08.jpg","eagle-09.jpg","eagle-10.jpg","eagle-11.jpg","eagle-12.jpg",
  "eagle-13.jpg","eagle-14.jpg","eagle-15.jpg","eagle-16.jpg","eagle-17.jpg","eagle-18.jpg",
  "eagle-19.jpg","eagle-20.jpg","eagle-21.jpg","eagle-22.jpg","eagle-23.jpg","eagle-24.jpg",
  "eagle-25.jpg","eagle-26.jpg","eagle-a.jpg","eagle-b.jpg","eagle-c.jpg",
  "eagle-batch1.jpg","eagle-batch2.jpg","eagle-batch3.jpg","eagle-circle.jpg","eagle-new.jpg","eagle-sheet.jpg",
];

async function eagleChunk(env, deps, key) {
  if (!deps || !deps.docGet) return null;
  try { return await deps.docGet(env, key); } catch { return null; }
}

async function eagleImage(env, deps, name) {
  const safe = String(name || "").replace(/[^a-z0-9._-]/gi, "");
  if (!/^eagle-[a-z0-9]+\.jpg$/i.test(safe)) return j({ error: "bad name" }, 400);
  const meta = await eagleChunk(env, deps, `eg:${safe}:meta`);
  if (!meta || !meta.n) return j({ error: "not found" }, 404);
  let b64 = "";
  for (let i = 0; i < meta.n; i++) {
    const part = await eagleChunk(env, deps, `eg:${safe}:${i}`);
    if (!part || !part.c) return j({ error: "missing part" }, 500);
    b64 += part.c;
  }
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bin, {
    headers: {
      "content-type": meta.m || "image/jpeg",
      "cache-control": "public, max-age=31536000, immutable",
      "content-length": String(bin.length),
    },
  });
}

function eaglesPage() {
  const cards = EAGLE_NAMES.map((n, i) =>
    `<button class="card" data-src="/app/eagle/${n}" aria-label="صورة ${i + 1}">` +
    `<img src="/app/eagle/${n}" alt="النسر العظيم ${i + 1}" loading="lazy" decoding="async" width="900" height="900"></button>`
  ).join("");
  return `<!doctype html><html lang="ar" dir="rtl"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<title>صور النسر العظيم</title>
<meta name="theme-color" content="#1b1c1d">
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  body{margin:0;background:#1b1c1d;color:#e9eaeb;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Naskh Arabic",sans-serif}
  header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:12px;padding:14px 16px;background:#1b1c1d}
  header a{color:#a8c7fa;text-decoration:none;font-size:22px;line-height:1}
  header h1{font-size:16px;font-weight:600;margin:0;flex:1}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;padding:0 12px 28px}
  .card{padding:0;background:#23262a;border:0;border-radius:14px;overflow:hidden;cursor:pointer;aspect-ratio:1/1}
  .card img{width:100%;height:100%;object-fit:cover;display:block;background:#23262a}
  #view{position:fixed;inset:0;background:rgba(10,11,12,.96);display:none;align-items:center;justify-content:center;z-index:20;padding:12px}
  #view.on{display:flex}
  #view img{max-width:100%;max-height:100%;border-radius:10px}
  #close{position:fixed;top:14px;left:14px;background:#23262a;color:#e9eaeb;border:0;border-radius:999px;width:42px;height:42px;font-size:20px;cursor:pointer}
</style></head>
<body>
<header><a href="/app" aria-label="رجوع">‹</a><h1>صور النسر العظيم</h1></header>
<div class="grid">${cards}</div>
<div id="view"><button id="close" aria-label="قفل">✕</button><img id="big" alt=""></div>
<script>
  var view=document.getElementById("view"), big=document.getElementById("big");
  document.querySelectorAll(".card").forEach(function(b){
    b.addEventListener("click", function(){ big.src=b.getAttribute("data-src"); view.classList.add("on"); });
  });
  document.getElementById("close").onclick=function(){ view.classList.remove("on"); big.src=""; };
  view.addEventListener("click", function(e){ if(e.target===view){ view.classList.remove("on"); big.src=""; } });
</script>
</body></html>`;
}

export async function handleApp(request, env, ctx, url, deps) {
  const p = url.pathname;
  if (p !== "/app" && !p.startsWith("/app/")) return null;

  if (p === "/app" || p === "/app/") {
    const k = String(url.searchParams.get("k") || "").trim();
    const real = await realKey(env);
    const useK = k && k === real ? k : "";
    const html = SHELL.replace(/__APPKEY__/g, useK).replace(/__BUILD__/g, BUILD);
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (p === "/app/sw.js") {
    return new Response(SW, {
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/app" },
    });
  }

  if (p === "/app/manifest.webmanifest") {
    const k = String(url.searchParams.get("k") || "").trim();
    const real = await realKey(env);
    const useK = k && k === real ? k : "";
    const manifest = {
      name: "النسر العظيم",
      short_name: "النسر",
      description: "مساعدك الشخصي — نفس البوت اللي على تليجرام، في تطبيق لوحده.",
      lang: "ar",
      dir: "rtl",
      start_url: `/app${useK ? `?k=${encodeURIComponent(useK)}` : ""}`,
      scope: "/app",
      display: "standalone",
      display_override: ["standalone", "fullscreen"],
      orientation: "portrait",
      background_color: "#0b0a09",
      theme_color: "#0b0a09",
      icons: [
        { src: "/app/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/app/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/app/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    };
    return new Response(JSON.stringify(manifest), {
      headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  }

  if (p === "/app/eagles") {
    return new Response(eaglesPage(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (p.startsWith("/app/eagle/")) return eagleImage(env, deps, p.slice("/app/eagle/".length));
  if (p === "/app/font.woff2") {
    const bin = Uint8Array.from(atob(FONT_WOFF2), (c) => c.charCodeAt(0));
    return new Response(bin, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=604800, immutable" } });
  }

  if (p === "/app/hero.jpg") {
    const bin = Uint8Array.from(atob(HERO.split(",")[1] || ""), (c) => c.charCodeAt(0));
    return new Response(bin, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=604800, immutable" } });
  }

  if (p.startsWith("/app/icons/")) {
    const name = p.slice("/app/icons/".length);
    const b64 = ICONS[name];
    if (!b64) return new Response("not found", { status: 404 });
    return png(b64);
  }

  if (p.startsWith("/app/api/")) {
    if (!(await authed(request, env, url))) return j({ error: "unauthorized" }, 401);
    if (p === "/app/api/chat" && request.method === "POST") return chatRoute(request, env, deps);
    if (p === "/app/api/callback" && request.method === "POST") return callbackRoute(request, env);
    if (p === "/app/api/plans") return j(PLANS(env));
    if (p === "/app/api/history") return historyRoute(env, deps);
    if (p === "/app/api/ping") return j({ ok: true, v: VERSION });
    return j({ error: "not found" }, 404);
  }

  return new Response("not found", { status: 404 });
}
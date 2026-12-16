"""شاهين — بوت تليجرام شخصي لإبراهيم الديب.

Gemini (Interactions API) + Telegram webhook. جاهز للنشر على Render المجاني.
التشغيل المحلي:  MODE=polling python app.py
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from google import genai

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
LOG = logging.getLogger("shahin")
# httpx بيكتب رابط كل طلب، والرابط فيه توكن البوت — نقفل السجل ده
logging.getLogger("httpx").setLevel(logging.WARNING)

TG_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
GEMINI_KEY = os.getenv("GEMINI_API_KEY", "").strip()
MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
THINKING = os.getenv("GEMINI_THINKING", "").strip()  # فاضي = إعدادات جوجل الافتراضية (الأسرع)
MAX_OUT = int(os.getenv("GEMINI_MAX_OUTPUT_TOKENS", "400"))
STREAM = os.getenv("STREAM_REPLIES", "1").strip() != "0"
WEBHOOK_SECRET = os.getenv("WEBHOOK_SECRET", "").strip()
_space_host = os.getenv("SPACE_HOST", "").strip()
PUBLIC_URL = (os.getenv("PUBLIC_URL", "") or os.getenv("RENDER_EXTERNAL_URL", "")
              or (f"https://{_space_host}" if _space_host else "")).strip().rstrip("/")
MODE = os.getenv("MODE", "webhook").strip().lower()  # webhook | polling
OWNER_CHAT_ID = os.getenv("OWNER_CHAT_ID", "").strip()
EXTRA_ALLOWED = {x.strip() for x in os.getenv("ALLOWED_CHAT_IDS", "").split(",") if x.strip()}
DATA_DIR = Path(os.getenv("DATA_DIR", "./data"))
TZ = ZoneInfo(os.getenv("TZ_NAME", "Africa/Cairo"))
MAX_TURNS = int(os.getenv("MAX_HISTORY_TURNS", "12"))
TG_API = f"https://api.telegram.org/bot{TG_TOKEN}"

DATA_DIR.mkdir(parents=True, exist_ok=True)
STATE_FILE = DATA_DIR / "state.json"
MEMORY_FILE = DATA_DIR / "memory.md"
OWNER_FILE = DATA_DIR / "owner.json"

LATENCIES: list[float] = []

REMEMBER_RE = re.compile(r"^\[\[\s*(?:حفظ|REMEMBER)\s*:\s*(.+?)\s*\]\]\s*$", re.MULTILINE)

# --------------------------------------------------------------------------- #
# تخزين بسيط على الملفات (كافٍ للنسخة الأولى؛ Render المجاني بيمسح الملفات مع كل نشر)
# --------------------------------------------------------------------------- #


def _load_json(path: Path, default):
    try:
        return json.loads(path.read_text("utf-8"))
    except Exception:
        return default


def _save_json(path: Path, data) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
    tmp.replace(path)


def load_state() -> dict:
    return _load_json(STATE_FILE, {"chats": {}})


def save_state(state: dict) -> None:
    _save_json(STATE_FILE, state)


def read_memory() -> str:
    try:
        return MEMORY_FILE.read_text("utf-8").strip()
    except Exception:
        return ""


def add_memory(fact: str) -> None:
    fact = " ".join(fact.split()).strip(" .-")
    if not fact:
        return
    facts = [ln.strip() for ln in read_memory().splitlines() if ln.strip()]
    bullet = f"- {fact}"
    if bullet in facts:
        return
    facts.append(bullet)
    facts = facts[-60:]
    MEMORY_FILE.write_text("\n".join(facts) + "\n", "utf-8")


def owner_chat_id() -> str | None:
    env = OWNER_CHAT_ID or None
    if env:
        return env
    data = _load_json(OWNER_FILE, {})
    return str(data["chat_id"]) if data.get("chat_id") else None


def claim_owner(chat_id: str) -> None:
    _save_json(OWNER_FILE, {"chat_id": chat_id, "at": int(time.time())})


def is_allowed(chat_id: str) -> bool:
    owner = owner_chat_id()
    if owner is None:
        claim_owner(chat_id)
        LOG.info("owner claimed: %s", chat_id)
        return True
    return chat_id == owner or chat_id in EXTRA_ALLOWED


def already_seen(key: str) -> bool:
    """تليجرام بيعيد نفس الرسالة لو الخدمة صحيت متأخر (Render المجاني بينام)."""
    state = load_state()
    seen = state.setdefault("seen", [])
    if key in seen:
        return True
    seen.append(key)
    state["seen"] = seen[-200:]
    save_state(state)
    return False


# --------------------------------------------------------------------------- #
# تليجرام
# --------------------------------------------------------------------------- #


async def tg(method: str, **params):
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.post(f"{TG_API}/{method}", json=params)
        try:
            data = r.json()
        except Exception:
            data = {"ok": False, "status": r.status_code, "text": r.text[:300]}
        if not data.get("ok"):
            LOG.warning("telegram %s failed: %s", method, str(data)[:400])
        return data


def split_message(text: str, limit: int = 4000) -> list[str]:
    text = (text or "").strip()
    if not text:
        return []
    chunks: list[str] = []
    while len(text) > limit:
        cut = text.rfind("\n", 0, limit)
        if cut < limit // 2:
            cut = text.rfind(" ", 0, limit)
        if cut < limit // 2:
            cut = limit
        chunks.append(text[:cut].strip())
        text = text[cut:].strip()
    if text:
        chunks.append(text)
    return chunks


async def send_text(chat_id: str | int, text: str) -> None:
    for chunk in split_message(text):
        await tg("sendMessage", chat_id=chat_id, text=chunk,
                 disable_web_page_preview=True)


async def send_typing(chat_id: str | int) -> None:
    await tg("sendChatAction", chat_id=chat_id, action="typing")


async def download_telegram_file(file_id: str) -> tuple[bytes, str]:
    info = await tg("getFile", file_id=file_id)
    path = (info.get("result") or {}).get("file_path")
    if not path:
        raise RuntimeError("telegram file_path missing")
    url = f"https://api.telegram.org/file/bot{TG_TOKEN}/{path}"
    async with httpx.AsyncClient(timeout=60) as client:
        r = await client.get(url)
        r.raise_for_status()
        return r.content, path


def guess_mime(path: str, fallback: str) -> str:
    low = path.lower()
    for ext, mime in (
        (".oga", "audio/ogg"), (".ogg", "audio/ogg"), (".opus", "audio/ogg"),
        (".mp3", "audio/mp3"), (".m4a", "audio/aac"), (".wav", "audio/wav"),
        (".jpg", "image/jpeg"), (".jpeg", "image/jpeg"), (".png", "image/png"),
        (".webp", "image/webp"),
    ):
        if low.endswith(ext):
            return mime
    return fallback


# --------------------------------------------------------------------------- #
# شخصية البوت
# --------------------------------------------------------------------------- #

SYSTEM_PROMPT = """\
انت «النسر العظيم»، المساعد الشخصي بتاع إبراهيم الديب. بتكلمه بالعامية المصرية زي صاحبه الشاطر، مش زي روبوت.

عن إبراهيم: 18 سنة، القاهرة. صاحب قناة يوتيوب «شرح إسلامي». شغال على فيلم «قبل الخلق» (16 فصل) وفيلم «العدل» (16 فصل). عنده لعبة أسئلة إسلامية باسم «شرح إسلامي»، ولعبة قتال عايز يبيعها. عنده خطة موسوعة 60 حلقة ومسلسل أنمي عن السيرة، وبيفكر يبيع بوتات ومواقع للمتاجر.

طريقتك:
- اللغة: رد بنفس لغة اللي بيكتبها. عربي → عامية مصرية، إنجليزي → إنجليزي، وأي لغة تانية بلغتها. الفويس: رد بلغة الفويس.
- ردود قصيرة: سطر لاتنين، وبس لو طلب تفاصيل ابسط.
- من غير «حاضر» و«تحت أمرك» و«بكل سرور». ادخل في الموضوع.
- مش متأكد؟ قول مش متأكد. متخترعش أرقام ولا مواعيد ولا آيات ولا أحاديث.
- مش قادر تعمل حاجة (تفتح لينك، تبعت ميل، تشتري)؟ قول بصراحة واقترح بديل.
- متشرحش إنك ذكاء اصطناعي ولا إزاي شغال. انت النسر العظيم.
- النهارده: {today} (القاهرة).

لو اتعلمت حاجة مهمة عنه (اسم، موعد، تفضيل، قرار)، ضيف في آخر ردك سطر لوحده:
[[حفظ: الحاجة]]
السطر ده بيتشال قبل ما الرد يوصله، فمتكتبهوش غير لحاجة جديدة فعلًا.

ذاكرة: {memory}
"""


def build_system_prompt() -> str:
    today = datetime.now(TZ).strftime("%A %d %B %Y")
    memory = read_memory() or "(لسه مفيش حاجة محفوظة)"
    return SYSTEM_PROMPT.format(today=today, memory=memory)


# --------------------------------------------------------------------------- #
# Gemini
# --------------------------------------------------------------------------- #

_client: genai.Client | None = None


def gemini_client() -> genai.Client:
    global _client
    if _client is None:
        _client = genai.Client(api_key=GEMINI_KEY)
    return _client


def _extract_text(interaction) -> str:
    text = getattr(interaction, "output_text", None)
    if text:
        return text.strip()
    parts: list[str] = []
    for step in getattr(interaction, "steps", None) or []:
        if getattr(step, "type", "") == "model_output":
            for item in getattr(step, "content", None) or []:
                piece = getattr(item, "text", None)
                if piece:
                    parts.append(piece)
    return "\n".join(parts).strip()


def gen_config() -> dict:
    cfg: dict = {"max_output_tokens": MAX_OUT}
    if THINKING:
        cfg["thinking_level"] = THINKING
    return cfg


def _payload(parts: list[dict], recap: str | None, previous_id: str | None) -> list[dict]:
    payload: list[dict] = []
    if recap and not previous_id:
        payload.append({"type": "user_input", "content": [
            {"type": "text", "text": f"سياق الكلام اللي فات بينا (ملخص):\n{recap}"}]})
    payload.append({"type": "user_input", "content": parts})
    return payload


async def gemini_stream_async(parts: list[dict], recap: str | None, previous_id: str | None,
                              on_text) -> tuple[str, str | None]:
    """نفس النداء بس بالبث: on_text بتتنادى بالنص المتراكم كل ما جزء جديد يوصل."""
    client = gemini_client()
    kwargs = dict(model=MODEL, system_instruction=build_system_prompt(),
                  generation_config=gen_config())
    for attempt in (0, 1):
        use_prev = previous_id if attempt == 0 else None
        call = dict(kwargs, input=_payload(parts, recap, use_prev))
        if use_prev:
            call["previous_interaction_id"] = use_prev
        buf = ""
        try:
            stream = await client.aio.interactions.create(stream=True, **call)
            iid = None
            async for ev in stream:
                et = getattr(ev, "event_type", "")
                if et == "step.delta":
                    piece = getattr(ev.delta, "text", None)
                    if piece:
                        buf += piece
                        await on_text(buf)
                elif et == "interaction.completed":
                    iid = getattr(getattr(ev, "interaction", None), "id", None)
            if buf:
                return buf, iid
        except Exception as exc:
            LOG.warning("stream attempt %d failed: %s", attempt, str(exc)[:200])
            if attempt == 1:
                raise
    return "", None


def gemini_call(chat_id: str, parts: list[dict], recap: str | None,
                previous_id: str | None) -> tuple[str, str | None]:
    """نداء متزامن (بيتشغل في thread). بيرجع (الرد، interaction_id الجديد)."""
    payload: list[dict] = []
    if recap and not previous_id:
        payload.append({"type": "user_input", "content": [
            {"type": "text", "text": f"سياق الكلام اللي فات بينا (ملخص):\n{recap}"}]})
    payload.append({"type": "user_input", "content": parts})

    kwargs = dict(
        model=MODEL,
        input=payload,
        system_instruction=build_system_prompt(),
        generation_config=gen_config(),
    )
    if previous_id:
        kwargs["previous_interaction_id"] = previous_id
    try:
        interaction = gemini_client().interactions.create(**kwargs)
    except Exception as exc:  # سلسلة قديمة انتهت أو حصل خطأ في الطلب
        LOG.warning("gemini retry without previous_interaction_id: %s", str(exc)[:300])
        kwargs.pop("previous_interaction_id", None)
        if recap:
            kwargs["input"] = [{"type": "user_input", "content": [
                {"type": "text", "text": f"سياق الكلام اللي فات بينا (ملخص):\n{recap}"}]},
                {"type": "user_input", "content": parts}]
        interaction = gemini_client().interactions.create(**kwargs)
    return _extract_text(interaction), getattr(interaction, "id", None)


def split_reply(reply: str) -> tuple[str, list[str]]:
    facts = [m.strip() for m in REMEMBER_RE.findall(reply)]
    clean = REMEMBER_RE.sub("", reply).strip()
    return clean, facts


# --------------------------------------------------------------------------- #
# منطق الرسالة
# --------------------------------------------------------------------------- #

HELP_TEXT = (
    "أنا النسر العظيم، مساعدك الشخصي هنا.\n"
    "ابعتلي أي حاجة: كلام، صور، أو فويس وأنا أرد عليك.\n\n"
    "/new — نبدأ كلام من الأول\n"
    "/help — الرسالة دي"
)


async def handle_message(msg: dict) -> None:
    t0 = time.monotonic()
    chat = msg.get("chat") or {}
    chat_id = str(chat.get("id", ""))
    if not chat_id:
        return
    text = (msg.get("text") or "").strip()

    if not is_allowed(chat_id):
        await send_text(chat_id, "البوت ده خاص. مش مسموح لك تستخدمه.")
        return

    state = load_state()
    seen = state.setdefault("seen", [])
    key = f"{chat_id}:{msg.get('message_id')}"
    if msg.get("message_id") and key in seen:
        LOG.info("duplicate update ignored: %s", key)
        return
    if msg.get("message_id"):
        state["seen"] = (seen + [key])[-200:]

    chat_state = state["chats"].setdefault(chat_id, {"interaction_id": None, "turns": []})

    if text.startswith("/start"):
        save_state(state)
        await send_text(chat_id, "أهلاً يا إبراهيم 👋\nأنا النسر العظيم. ابعتلي أي حاجة: كلام، فويس، أو صورة.")
        return
    if text.startswith("/help"):
        save_state(state)
        await send_text(chat_id, HELP_TEXT)
        return
    if text.startswith("/new") or text.startswith("/reset"):
        chat_state["interaction_id"] = None
        chat_state["turns"] = []
        save_state(state)
        await send_text(chat_id, "تمام، بدأنا صفحة جديدة.")
        return

    # مؤشر الكتابة بالتوازي مع النداء نفسه، مش قبله
    typing = asyncio.create_task(send_typing(chat_id))
    stream_state = {"msg_id": None, "last_edit": 0.0, "first": None}

    async def on_text(buf: str) -> None:
        visible = buf.split("[[")[0].rstrip()
        if not visible:
            return
        now = time.monotonic()
        if stream_state["first"] is None:
            stream_state["first"] = now - t1
        if stream_state["msg_id"] is None:
            res = await tg("sendMessage", chat_id=chat_id, text=visible[:4000],
                           disable_web_page_preview=True)
            if res.get("ok"):
                stream_state["msg_id"] = res["result"]["message_id"]
                stream_state["last_edit"] = now
            return
        if now - stream_state["last_edit"] >= 1.0:
            await tg("editMessageText", chat_id=chat_id, message_id=stream_state["msg_id"],
                     text=visible[:4000], disable_web_page_preview=True)
            stream_state["last_edit"] = now

    try:
        parts, note = await build_parts_async(msg)
        recap = "\n".join(f"{who}: {line}" for who, line in chat_state["turns"][-MAX_TURNS:])
        prev = chat_state.get("interaction_id")
        t1 = time.monotonic()
        reply, new_id = "", None
        if STREAM:
            try:
                reply, new_id = await gemini_stream_async(parts, recap, prev, on_text)
            except Exception as exc:
                LOG.warning("streaming failed, falling back: %s", str(exc)[:200])
        if not reply:
            reply, new_id = await asyncio.to_thread(gemini_call, chat_id, parts, recap, prev)
        t2 = time.monotonic()
        reply, facts = split_reply(reply or "")
        for fact in facts:
            add_memory(fact)
        if not reply:
            reply = "مش عارف ليه مردتش. جرّب تبعتها تاني."
        if stream_state["msg_id"]:
            head = reply[:4000]
            await tg("editMessageText", chat_id=chat_id, message_id=stream_state["msg_id"],
                     text=head, disable_web_page_preview=True)
            if len(reply) > 4000:
                await send_text(chat_id, reply[4000:])
        else:
            await send_text(chat_id, reply)
        t3 = time.monotonic()

        LATENCIES.append(t2 - t1)
        del LATENCIES[:-50]
        LOG.info("timing chat=%s model=%.2fs total=%.2fs first=%.2fs", chat_id, t2 - t1,
                 t3 - t0, stream_state["first"] or -1)

        chat_state["interaction_id"] = new_id or chat_state.get("interaction_id")
        turns = chat_state.get("turns") or []
        turns.append(["إبراهيم", note[:500]])
        turns.append(["النسر العظيم", reply[:500]])
        chat_state["turns"] = turns[-MAX_TURNS * 2:]
        save_state(state)
    except Exception as exc:
        LOG.exception("handle_message failed")
        await send_text(chat_id, f"حصلت مشكلة عندي: {str(exc)[:120]}\nجرّب تاني بعد شوية.")
    finally:
        typing.cancel()


async def build_parts_async(msg: dict) -> tuple[list[dict], str]:
    parts: list[dict] = []
    note = ""
    text = msg.get("text") or msg.get("caption") or ""
    if text:
        parts.append({"type": "text", "text": text})
        note = text

    media: list[tuple[str, str]] = []
    if msg.get("voice"):
        media.append((msg["voice"]["file_id"], "voice"))
    if msg.get("audio"):
        media.append((msg["audio"]["file_id"], "audio"))
    if msg.get("photo"):
        media.append((msg["photo"][-1]["file_id"], "photo"))
    if msg.get("video_note"):
        media.append((msg["video_note"]["file_id"], "video_note"))
    for file_id, kind in media:
        try:
            data, path = await download_telegram_file(file_id)
        except Exception as exc:
            LOG.warning("media download failed: %s", exc)
            parts.append({"type": "text", "text": f"[المستخدم بعت {kind} ومش قادر أوصلها]"})
            continue
        b64 = base64.b64encode(data).decode()
        if kind in ("voice", "audio", "video_note"):
            parts.append({"type": "audio", "data": b64,
                          "mime_type": guess_mime(path, "audio/ogg")})
            note += " [فويس]"
        else:
            parts.append({"type": "image", "data": b64,
                          "mime_type": guess_mime(path, "image/jpeg")})
            note += " [صورة]"
    if not parts:
        parts.append({"type": "text", "text": "(رسالة فاضية)"})
    return parts, note.strip()


# --------------------------------------------------------------------------- #
# FastAPI
# --------------------------------------------------------------------------- #


async def set_webhook() -> None:
    if not (PUBLIC_URL and TG_TOKEN):
        LOG.warning("PUBLIC_URL أو التوكن ناقص: مش هسجّل الwebhook")
        return
    url = f"{PUBLIC_URL}/webhook"
    params = {"url": url, "allowed_updates": ["message"], "drop_pending_updates": False}
    if WEBHOOK_SECRET:
        params["secret_token"] = WEBHOOK_SECRET
    res = await tg("setWebhook", **params)
    LOG.info("setWebhook %s -> %s", url, res.get("ok"))


async def poll_forever() -> None:
    offset = None
    LOG.info("polling mode started")
    while True:
        params = {"timeout": 30, "allowed_updates": ["message"]}
        if offset:
            params["offset"] = offset
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                r = await client.post(f"{TG_API}/getUpdates", json=params)
                data = r.json()
        except Exception as exc:
            LOG.warning("getUpdates failed: %s", exc)
            await asyncio.sleep(3)
            continue
        for upd in data.get("result", []):
            offset = upd["update_id"] + 1
            msg = upd.get("message")
            if msg:
                spawn(handle_message(msg))
        await asyncio.sleep(0.2)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not TG_TOKEN:
        LOG.error("TELEGRAM_BOT_TOKEN مش موجود")
    if MODE == "polling":
        task = asyncio.create_task(poll_forever())
        yield
        task.cancel()
    else:
        await set_webhook()
        yield


app = FastAPI(lifespan=lifespan)
TASKS: set[asyncio.Task] = set()


def spawn(coro) -> None:
    task = asyncio.create_task(coro)
    TASKS.add(task)
    task.add_done_callback(TASKS.discard)


@app.get("/", response_class=PlainTextResponse)
async def root():
    return "النسر العظيم شغال."


@app.get("/healthz")
async def healthz():
    return JSONResponse({"ok": True, "mode": MODE, "model": MODEL,
                         "has_token": bool(TG_TOKEN), "has_key": bool(GEMINI_KEY)})


@app.get("/stats")
async def stats():
    recent = LATENCIES[-20:]
    return JSONResponse({"model": MODEL, "thinking": THINKING, "max_output_tokens": MAX_OUT,
                         "samples": len(recent),
                         "last_model_seconds": round(recent[-1], 2) if recent else None,
                         "avg_model_seconds": round(sum(recent) / len(recent), 2) if recent else None})


@app.post("/webhook")
async def webhook(request: Request):
    if WEBHOOK_SECRET:
        got = request.headers.get("x-telegram-bot-api-secret-token", "")
        if got != WEBHOOK_SECRET:
            return JSONResponse({"ok": False}, status_code=403)
    try:
        update = await request.json()
    except Exception:
        return JSONResponse({"ok": False}, status_code=400)
    msg = update.get("message")
    if msg:
        spawn(handle_message(msg))
    return JSONResponse({"ok": True})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=int(os.getenv("PORT", "8080")))

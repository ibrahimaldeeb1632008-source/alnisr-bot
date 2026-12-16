"""اختبارات محلية من غير تليجرام ولا Gemini حقيقيين.

التشغيل:  cd shahin && python -m pytest -q   (أو python tests/test_local.py)
"""
import asyncio
import os
import sys
import tempfile

TMP = tempfile.mkdtemp(prefix="shahin-test-")
os.environ.setdefault("TELEGRAM_BOT_TOKEN", "123:TEST")
os.environ.setdefault("GEMINI_API_KEY", "test-key")
os.environ.setdefault("DATA_DIR", TMP)
os.environ.setdefault("MODE", "webhook")
os.environ.setdefault("WEBHOOK_SECRET", "s3cret")
os.environ.setdefault("OWNER_CHAT_ID", "")

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import app  # noqa: E402

SENT: list[tuple] = []


async def fake_tg(method, **params):
    SENT.append((method, params))
    return {"ok": True, "result": True}


def fake_gemini(chat_id, parts, recap, previous_id):
    fake_gemini.last = {"parts": parts, "recap": recap, "previous": previous_id}
    return "تمام يا إبراهيم، هعمل كده.\n[[حفظ: بيحب الردود القصيرة]]", "int-123"


def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


def test_split_message():
    long = "سطر\n" * 3000
    chunks = app.split_message(long)
    assert len(chunks) > 1
    assert all(len(c) <= 4000 for c in chunks)
    assert "".join(chunks).replace("\n", "") == long.replace("\n", "")


def test_split_reply_strips_marker():
    clean, facts = app.split_reply("أهلاً\n[[حفظ: اسمه إبراهيم]]\n")
    assert clean == "أهلاً"
    assert facts == ["اسمه إبراهيم"]


def test_memory_roundtrip():
    app.add_memory("بيشتغل على فيلم العدل")
    app.add_memory("بيشتغل على فيلم العدل")  # مكرر
    mem = app.read_memory()
    assert mem.count("فيلم العدل") == 1
    assert "ذاكرة" not in mem


def test_owner_claim_and_gate():
    app._save_json(app.OWNER_FILE, {})
    assert app.is_allowed("111") is True
    assert app.is_allowed("111") is True
    assert app.is_allowed("222") is False


def reset_state():
    app._save_json(app.STATE_FILE, {"chats": {}})


def test_handle_message_end_to_end():
    SENT.clear()
    reset_state()
    app.tg = fake_tg
    app.gemini_call = fake_gemini
    msg = {"message_id": 1, "chat": {"id": 111}, "text": "عامل إيه يا شاهين"}
    run(app.handle_message(msg))
    methods = [m for m, _ in SENT]
    assert "sendChatAction" in methods
    assert "sendMessage" in methods
    sent_text = [p["text"] for m, p in SENT if m == "sendMessage"][-1]
    assert "هعمل كده" in sent_text
    assert "[[حفظ" not in sent_text
    assert "الردود القصيرة" in app.read_memory()
    state = app.load_state()
    assert state["chats"]["111"]["interaction_id"] == "int-123"
    assert len(state["chats"]["111"]["turns"]) == 2


def test_handle_message_second_turn_passes_previous_id():
    SENT.clear()
    app._save_json(app.STATE_FILE, {"chats": {"111": {
        "interaction_id": "int-123",
        "turns": [["إبراهيم", "عامل إيه يا شاهين"], ["النسر العظيم", "تمام"]]}}})
    app.tg = fake_tg
    app.gemini_call = fake_gemini
    run(app.handle_message({"chat": {"id": 111}, "text": "وبعدين؟"}))
    assert fake_gemini.last["previous"] == "int-123"
    assert "عامل إيه" in fake_gemini.last["recap"]


def test_stranger_blocked():
    SENT.clear()
    app.tg = fake_tg
    run(app.handle_message({"chat": {"id": 999}, "text": "هاي"}))


def test_new_command_resets():
    reset_state()
    app.tg = fake_tg
    run(app.handle_message({"chat": {"id": 111}, "text": "/new"}))
    assert app.load_state()["chats"]["111"]["interaction_id"] is None


def test_webhook_secret():
    from fastapi.testclient import TestClient

    with TestClient(app.app) as client:
        bad = client.post("/webhook", json={"message": {"chat": {"id": 1}, "text": "x"}})
        assert bad.status_code == 403
        ok = client.post("/webhook", headers={"x-telegram-bot-api-secret-token": "s3cret"},
                         json={"update_id": 1})
        assert ok.status_code == 200
        health = client.get("/healthz")
        assert health.json()["ok"] is True


def test_duplicate_message_ignored():
    SENT.clear()
    reset_state()
    app.tg = fake_tg
    app.gemini_call = fake_gemini
    msg = {"message_id": 777, "chat": {"id": 111}, "text": "مرة واحدة"}
    run(app.handle_message(msg))
    first = len([m for m, _ in SENT if m == "sendMessage"])
    run(app.handle_message(msg))
    second = len([m for m, _ in SENT if m == "sendMessage"])
    assert first == second


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
    print("كل الاختبارات عدّت")

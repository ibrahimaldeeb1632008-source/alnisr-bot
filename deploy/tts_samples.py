"""يولّد عينة من كل مزود TTS بنفس الجملة المصرية ويقيس الزمن.

    GROQ_API_KEY=... EASYVOICE_API_KEY=... python deploy/tts_samples.py
"""
import base64
import json
import os
import time
from pathlib import Path

import httpx

SENTENCE = "أهلاً بيك يا إبراهيم، أنا النسر العظيم. اسألني أي حاجة وأنا أجاوبك."
OUT = Path("/downloads/shahin/samples")
OUT.mkdir(parents=True, exist_ok=True)


def groq(voice="fahad"):
    t0 = time.time()
    r = httpx.post(
        "https://api.groq.com/openai/v1/audio/speech",
        headers={"Authorization": f"Bearer {os.environ['GROQ_API_KEY']}"},
        json={
            "model": "canopylabs/orpheus-arabic-saudi",
            "voice": voice,
            "input": SENTENCE,
            "response_format": "wav",
        },
        timeout=90,
    )
    ms = int((time.time() - t0) * 1000)
    if r.status_code != 200:
        print("groq", voice, r.status_code, r.text[:300])
        return None
    p = OUT / f"groq_{voice}.wav"
    p.write_bytes(r.content)
    print("groq", voice, ms, "ms", len(r.content), "bytes", p)
    return p


def easyvoice(voice="nova"):
    base = os.environ.get("EASYVOICE_BASE", "https://easyvoice.ae/api/v1")
    t0 = time.time()
    r = httpx.post(
        f"{base}/audio/speech",
        headers={"Authorization": f"Bearer {os.environ['EASYVOICE_API_KEY']}"},
        json={"model": "kokoro", "voice": voice, "input": SENTENCE, "response_format": "mp3"},
        timeout=90,
    )
    ms = int((time.time() - t0) * 1000)
    if r.status_code != 200:
        print("easyvoice", voice, r.status_code, r.text[:300])
        return None
    p = OUT / f"easyvoice_{voice}.mp3"
    p.write_bytes(r.content)
    print("easyvoice", voice, ms, "ms", len(r.content), "bytes", p)
    return p


if __name__ == "__main__":
    if os.environ.get("GROQ_API_KEY"):
        for v in ("fahad", "sultan", "abdullah", "noura"):
            groq(v)
    if os.environ.get("EASYVOICE_API_KEY"):
        easyvoice()

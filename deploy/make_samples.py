import base64, os, subprocess, sys
from google import genai

TEXT = "أنا النسر العظيم، مساعدك الشخصي في شغلك وأفلامك. تحب نبدأ بإيه النهاردة؟"
VOICES = ["ar-eg-advisor-6", "ar-eg-advisor-7", "ar-eg-assistant-3", "ar-eg-assistant-11"]

client = genai.Client(api_key=os.environ["GEMINI_API_KEY"], http_options={"api_version": "v1beta"})
for v in VOICES:
    it = client.interactions.create(
        model="gemini-3.8-flash-tts",
        input=[{"type": "user_input", "content": [{"type": "text", "text": TEXT}]}],
        response_format={"type": "audio"},
        generation_config={"speech_config": [{"voice": v}]},
    )
    wav = f"/tmp/{v}.wav"
    open(wav, "wb").write(base64.b64decode(it.output_audio.data))
    out = f"/downloads/voices/{v}.ogg"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-c:a", "libopus", "-b:a", "48k", "-ar", "48000", out], check=True)
    dur = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", out], capture_output=True, text=True).stdout.strip()
    print(v, "->", out, f"{float(dur):.1f}s", os.path.getsize(out), "bytes", flush=True)

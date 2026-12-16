import base64, os, subprocess, sys
from google import genai

text = sys.argv[1]
out = sys.argv[2]
client = genai.Client(api_key=os.environ["GEMINI_API_KEY"], http_options={"api_version": "v1beta"})
it = client.interactions.create(
    model="gemini-3.8-flash-tts",
    input=[{"type": "user_input", "content": [{"type": "text", "text": text}]}],
    response_format={"type": "audio"},
    generation_config={"speech_config": [{"voice": "Charon"}]},
)
wav = out.replace(".ogg", ".wav")
open(wav, "wb").write(base64.b64decode(it.output_audio.data))
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-c:a", "libopus", "-b:a", "32k", out], check=True)
print("wrote", out, os.path.getsize(out), "bytes")

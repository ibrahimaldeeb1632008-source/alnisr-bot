"""ينشر بوت النسر العظيم على Cloudflare Workers ويظبط الwebhook.

  CLOUDFLARE_API_TOKEN=... TELEGRAM_BOT_TOKEN=... GEMINI_API_KEY=... \
  WEBHOOK_SECRET=... python deploy/cf_deploy.py
"""
import json
import os
import sys
from pathlib import Path

import httpx

API = "https://api.cloudflare.com/client/v4"
if os.environ.get("CLOUDFLARE_API_TOKEN"):
    H = {"Authorization": f"Bearer {os.environ['CLOUDFLARE_API_TOKEN']}"}
else:  # Global API Key (الطريق الأقصر لو التوكن المحدود صعب)
    H = {"X-Auth-Email": os.environ["CLOUDFLARE_EMAIL"],
         "X-Auth-Key": os.environ["CLOUDFLARE_GLOBAL_KEY"]}
SCRIPT = "alnisr"
ROOT = Path(__file__).resolve().parent.parent
CODE = (ROOT / "worker" / "index.js").read_bytes()


def main() -> int:
    with httpx.Client(base_url=API, headers=H, timeout=60) as c:
        accs = c.get("/accounts").json()
        if not accs.get("success"):
            print("accounts failed:", json.dumps(accs)[:400])
            return 1
        acct = accs["result"][0]["id"]
        print("account:", acct, accs["result"][0].get("name"))

        ns_list = c.get(f"/accounts/{acct}/storage/kv/namespaces").json()
        ns_id = None
        for ns in ns_list.get("result", []):
            if ns.get("title") == "alnisr-state":
                ns_id = ns["id"]
        if not ns_id:
            r = c.post(f"/accounts/{acct}/storage/kv/namespaces", json={"title": "alnisr-state"}).json()
            ns_id = r["result"]["id"]
        print("kv namespace:", ns_id)

        sub = c.get(f"/accounts/{acct}/workers/subdomain").json()
        if not sub.get("success") or not sub.get("result", {}).get("subdomain"):
            c.put(f"/accounts/{acct}/workers/subdomain", json={"subdomain": "alnisr"})
            sub = c.get(f"/accounts/{acct}/workers/subdomain").json()
        subdomain = sub["result"]["subdomain"]
        print("workers.dev subdomain:", subdomain)

        metadata = {
            "main_module": "index.js",
            "compatibility_date": "2026-12-01",
            "bindings": [
                {"type": "kv_namespace", "name": "STATE", "namespace_id": ns_id},
                {"type": "secret_text", "name": "TELEGRAM_BOT_TOKEN",
                 "text": os.environ["TELEGRAM_BOT_TOKEN"]},
                {"type": "secret_text", "name": "GEMINI_API_KEY",
                 "text": os.environ["GEMINI_API_KEY"]},
                {"type": "secret_text", "name": "WEBHOOK_SECRET",
                 "text": os.environ["WEBHOOK_SECRET"]},
                {"type": "plain_text", "name": "OWNER_CHAT_ID",
                 "text": os.environ.get("OWNER_CHAT_ID", "")},
                {"type": "plain_text", "name": "GEMINI_MODEL",
                 "text": os.environ.get("GEMINI_MODEL", "gemini-3.1-flash-lite")},
                {"type": "plain_text", "name": "VOICE_REPLY",
                 "text": os.environ.get("VOICE_REPLY", "voice")},
                {"type": "plain_text", "name": "VOICE_ID",
                 "text": os.environ.get("VOICE_ID", "algenib")},
                {"type": "plain_text", "name": "VOICE_STYLE",
                 "text": os.environ.get("VOICE_STYLE", "deep, gravelly, heavy, confident and calm")},
                {"type": "plain_text", "name": "TTS_MODEL",
                 "text": os.environ.get("TTS_MODEL", "gemini-3.8-flash-lite-tts")},
            ],
        }
        files = {
            "metadata": ("metadata.json", json.dumps(metadata), "application/json"),
            "index.js": ("index.js", CODE, "application/javascript+module"),
        }
        up = c.put(f"/accounts/{acct}/workers/scripts/{SCRIPT}", files=files)
        body = up.json()
        print("upload:", up.status_code, body.get("success"), json.dumps(body.get("errors", []))[:300])
        if not body.get("success"):
            return 1

        url = f"https://{SCRIPT}.{subdomain}.workers.dev"
        print("worker url:", url)
    return 0


if __name__ == "__main__":
    sys.exit(main())

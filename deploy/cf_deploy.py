"""ينشر بوت النسر العظيم على Cloudflare Workers (بنسختين: index.js + billing.js)
ويظبط الwebhook لو طلبت.

    CLOUDFLARE_API_TOKEN=... TELEGRAM_BOT_TOKEN=... GEMINI_API_KEY=... \
    WEBHOOK_SECRET=... PAYWALL_ENABLED=on VODAFONE_CASH_NUMBER=01021038392 \
    python deploy/cf_deploy.py --set-webhook

ده بديل deploy/cf_deploy.py القديم. الفرق الوحيد المهم: بيرفع billing.js كمان
(لأن الworker بقى moduleين)، وبيحط متغيرات الاشتراك، وبـ--set-webhook بيظبط
الwebhook مع allowed_updates اللي فيها callback_query وpre_checkout_query.
"""
import json
import os
import sys
from pathlib import Path

import httpx

API = "https://api.cloudflare.com/client/v4"
SCRIPT = os.environ.get("WORKER_NAME", "alnisr")
KV_TITLE = os.environ.get("KV_TITLE", "alnisr-state")

ROOT = Path(__file__).resolve().parent.parent
MODULES = {
    "index.js": ROOT / "worker" / "index.js",
    "billing.js": ROOT / "worker" / "billing.js",
}


def cf_headers() -> dict:
    if os.environ.get("CLOUDFLARE_API_TOKEN"):
        return {"Authorization": f"Bearer {os.environ['CLOUDFLARE_API_TOKEN']}"}
    # Global API Key (الطريق الأقصر لو التوكن المحدود صعب)
    return {
        "X-Auth-Email": os.environ["CLOUDFLARE_EMAIL"],
        "X-Auth-Key": os.environ["CLOUDFLARE_GLOBAL_KEY"],
    }


def binding(name: str, default: str, secret: bool = False) -> dict:
    if secret:
        return {"type": "secret_text", "name": name, "text": os.environ[name]}
    return {"type": "plain_text", "name": name, "text": os.environ.get(name, default)}


def main() -> int:
    for path in MODULES.values():
        if not path.exists():
            print(f"missing module: {path}")
            return 1

    with httpx.Client(base_url=API, headers=cf_headers(), timeout=60) as c:
        accs = c.get("/accounts").json()
        if not accs.get("success"):
            print("accounts failed:", json.dumps(accs)[:400])
            return 1
        acct = accs["result"][0]["id"]
        print("account:", acct, accs["result"][0].get("name"))

        # KV namespace (الحالة والعدادات)
        ns_list = c.get(f"/accounts/{acct}/storage/kv/namespaces").json()
        ns_id = next((ns["id"] for ns in ns_list.get("result", []) if ns.get("title") == KV_TITLE), None)
        if not ns_id:
            r = c.post(f"/accounts/{acct}/storage/kv/namespaces", json={"title": KV_TITLE}).json()
            ns_id = r["result"]["id"]
            print("kv namespace created:", ns_id)
        else:
            print("kv namespace:", ns_id)

        # subdomain بتاع العامل
        sub = c.get(f"/accounts/{acct}/workers/subdomain").json()
        if not sub.get("success") or not sub.get("result", {}).get("subdomain"):
            c.put(f"/accounts/{acct}/workers/subdomain", json={"subdomain": SCRIPT})
            sub = c.get(f"/accounts/{acct}/workers/subdomain").json()
        subdomain = sub["result"]["subdomain"]
        url = f"https://{SCRIPT}.{subdomain}.workers.dev"
        print("worker url:", url)

        metadata = {
            "main_module": "index.js",
            "compatibility_date": "2026-12-01",
            "triggers": {"crons": ["0 7 * * *"]},
            "bindings": [
                {"type": "kv_namespace", "name": "STATE", "namespace_id": ns_id},
                {"type": "ai", "name": "AI"},
                binding("TELEGRAM_BOT_TOKEN", "", secret=True),
                binding("GEMINI_API_KEY", "", secret=True),
                binding("WEBHOOK_SECRET", "", secret=True),
                # شخصية البوت والصوت
                binding("OWNER_CHAT_ID", ""),
                binding("GEMINI_MODEL", "gemini-3.1-flash-lite"),
                binding("GEMINI_MODEL_STRONG", "gemini-3.6-flash"),
                binding("GEMINI_MODEL_FALLBACK", "gemini-3.8-flash"),
                binding("MODEL_TIMEOUT_MS", "12000"),
                binding("MODEL_TIMEOUT_MS_2", "6000"),
                binding("GROQ_MODEL", "qwen/qwen3.8-27b"),
                binding("GROQ_MODEL_2", "openai/gpt-oss-120b"),
                {"type": "secret_text", "name": "GROQ_API_KEY", "text": os.environ.get("GROQ_API_KEY", "")},
                binding("GEMINI_MODEL_AUDIO", "gemini-3.5-flash-lite"),
                binding("VOICE_REPLY", "voice"),
                binding("VOICE_ID", "charon"),
                binding("VOICE_STYLE", "calm, deep, clear, informative narration"),
                binding("TTS_MODEL", "gemini-3.8-flash-lite-tts"),
                # الاشتراك
                binding("PAYWALL_ENABLED", "off"),
                binding("VODAFONE_CASH_NUMBER", ""),
                binding("SUPPORT_CONTACT", ""),
                binding("PRICE_EGP", "100"),
                binding("PRICE_STARS", "200"),
                binding("STARS_ENABLED", "off"),
                binding("SUB_DAYS", "30"),
                binding("PLAN_30_DAYS", "30"),
                binding("PLAN_30_PRICE", "150"),
                binding("PLAN_30_WAS", "200"),
                binding("PLAN_90_DAYS", "90"),
                binding("PLAN_90_PRICE", "350"),
                binding("PLAN_90_WAS", "450"),
                binding("PLAN_180_DAYS", "180"),
                binding("PLAN_180_PRICE", "690"),
                binding("PLAN_180_WAS", "980"),
                binding("PLAN_365_DAYS", "365"),
                binding("PLAN_365_PRICE", "970"),
                binding("PLAN_365_WAS", "1140"),
                binding("FREE_DAILY_MESSAGES", "100"),
                binding("FREE_MAX_OUT", "120"),
                binding("PLUS_DAILY_MESSAGES", "60"),
                binding("PLUS_DAILY_VOICE", "3"),
                binding("FREE_DAILY_VOICE", "3"),
                binding("PLUS_MAX_OUT", "300"),
                binding("VOICE_GLOBAL_DAILY", "10"),
            ],
        }

        files = {"metadata": ("metadata.json", json.dumps(metadata), "application/json")}
        for name, path in MODULES.items():
            files[name] = (name, path.read_bytes(), "application/javascript+module")

        up = c.put(f"/accounts/{acct}/workers/scripts/{SCRIPT}", files=files)
        body = up.json()
        print("upload:", up.status_code, body.get("success"), json.dumps(body.get("errors", []))[:300])
        if not body.get("success"):
            return 1

    # cron: تذكيرات الاشتراك كل يوم ٧ الصبح UTC (١٠ القاهرة)
    with httpx.Client(base_url=API, headers=cf_headers(), timeout=60) as c:
        accs = c.get("/accounts").json()
        acct = accs["result"][0]["id"]
        sch = c.put(f"/accounts/{acct}/workers/scripts/{SCRIPT}/schedules", json=[{"cron": "0 7 * * *"}])
        print("schedules:", sch.status_code, json.dumps(sch.json().get("result", {}))[:200])

    if "--set-webhook" in sys.argv:
        token = os.environ["TELEGRAM_BOT_TOKEN"]
        payload = {
            "url": f"{url}/webhook",
            "allowed_updates": ["message", "callback_query", "pre_checkout_query"],
            "drop_pending_updates": False,
        }
        if os.environ.get("WEBHOOK_SECRET"):
            payload["secret_token"] = os.environ["WEBHOOK_SECRET"]
        r = httpx.post(f"https://api.telegram.org/bot{token}/setWebhook", json=payload, timeout=30).json()
        print("setWebhook:", r.get("ok"), r.get("description", ""))
        if not r.get("ok"):
            return 1
        info = httpx.get(f"https://api.telegram.org/bot{token}/getWebhookInfo", timeout=30).json()
        res = info.get("result", {})
        print("webhook now:", res.get("url"), "allowed_updates:", res.get("allowed_updates"))

    print("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())

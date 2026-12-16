# النسر العظيم — بوت تليجرام شخصي

مساعد شخصي على تليجرام، بالعامية المصرية، شغال على Gemini (موديل `gemini-3.5-flash-lite` — مجاني على الخطة المجانية من Google AI Studio).

## إيه اللي بيعمله

- بيرد على الرسايل النصية بالعامية المصرية، وبيعرف إبراهيم وشغله (قناة «شرح إسلامي»، قبل الخلق، فيلم العدل، الموسوعة، السيرة).
- بيفهم الرسايل الصوتية (فويس) والصور — بيتبعتوا لـGemini زي ما هما.
- بيفتكر سياق الكلام (سيرفر Gemini بيحتفظ بسلسلة المحادثة) وبيحفظ حقائق دائمة في `data/memory.md` بتتحط في أول كل محادثة.
- محمي: أول واحد يعمل `/start` بيبقى صاحب البوت، وأي حد تاني بيترفض.


## النشر الحالي: Cloudflare Workers (مجاني، من غير كارت)

البوت شغال على `https://alnisr.alnisr.workers.dev` — الكود في `worker/index.js`، والنشر بسكربت `deploy/cf_deploy.py`.

- `worker/index.js`: البوت كامل (webhook + Gemini + KV للذاكرة والحماية).
- `deploy/cf_deploy.py`: يعمل KV namespace، يرفع الـWorker، يفعّل workers.dev، ويحط المتغيرات.
- `tests/worker_local_test.mjs`: اختبار محلي للـWorker (Gemini حقيقي + تليجرام مزيّف) — `node tests/worker_local_test.mjs`.
- `deploy/test_voice.py`: يولّد فويس عربي وبيختبر إن الموديل بيفهم الصوت.
- `deploy/bench*.py`: قياس زمن الرد لموديلات مختلفة.

نشر تحديث بعد أي تعديل:
```bash
CLOUDFLARE_API_TOKEN=... TELEGRAM_BOT_TOKEN=... GEMINI_API_KEY=... WEBHOOK_SECRET=... \
  OWNER_CHAT_ID=... python deploy/cf_deploy.py
```

## نسخة بايثون (بديلة، لأي سيرفر عادي)

`app.py` نفس البوت بلغة بايثون، جاهز لـRender أو أي VPS — `render.yaml` موجود، بس Render بقت بتطلب كارت حتى للخطة المجانية.

## الملفات

| ملف | وظيفته |
| --- | --- |
| `app.py` | كل الكود: webhook تليجرام + Gemini + الذاكرة |
| `requirements.txt` | المكتبات |
| `render.yaml` | ملف نشر جاهز على Render |
| `.env.example` | كل المتغيرات المطلوبة |
| `tests/test_local.py` | اختبارات محلية من غير نت |

## تشغيل محلي

```bash
pip install -r requirements.txt
export TELEGRAM_BOT_TOKEN=...   # من BotFather
export GEMINI_API_KEY=...       # من aistudio.google.com/apikey
export MODE=polling
python app.py
```

في وضع `polling` البوت بيشتغل من غير رابط عام (مناسب للتجربة على اللابتوب).

## النشر على Render (مجاني)

1. ارفع المجلد على ريبو GitHub (عام أو خاص).
2. في Render: **New → Blueprint** واختار الريبو، أو **New → Web Service** واختار Python.
3. الإعدادات:
   - Build: `pip install -r requirements.txt`
   - Start: `uvicorn app:app --host 0.0.0.0 --port $PORT`
   - Health check path: `/healthz`
4. المتغيرات: `TELEGRAM_BOT_TOKEN`، `GEMINI_API_KEY`، و`WEBHOOK_SECRET` (نص عشوائي طويل).
   `PUBLIC_URL` مش لازم على Render — بيتاخد تلقائي من `RENDER_EXTERNAL_URL`.
5. أول ما الخدمة تقوم، البوت بيسجّل الwebhook بنفسه مع تليجرام.

## المتغيرات

| متغير | إلزامي | افتراضي | ملاحظات |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | آه | — | من BotFather |
| `GEMINI_API_KEY` | آه | — | AI Studio |
| `GEMINI_MODEL` | لا | `gemini-3.5-flash-lite` | مجاني على الخطة المجانية |
| `GEMINI_THINKING` | لا | `low` | `minimal` أسرع، `high` أذكى |
| `WEBHOOK_SECRET` | يفضل | فاضي | لازم يطابق اللي تليجرام هيبعته |
| `PUBLIC_URL` | على Render لأ | `RENDER_EXTERNAL_URL` | |
| `MODE` | لا | `webhook` | `polling` للتجربة المحلية |
| `OWNER_CHAT_ID` | لا | أول واحد يعمل `/start` | تقفيل البوت على شخص واحد |
| `ALLOWED_CHAT_IDS` | لا | فاضي | تشاتات إضافية مسموحة |
| `DATA_DIR` | لا | `./data` | مكان الذاكرة والحالة |

## حدود النسخة الأولى (بصراحة)

- **الاستضافة المجانية في Render بتنام** بعد ربع ساعة من غير رسايل؛ أول رسالة بعد النوم بتاخد ٣٠–٦٠ ثانية. الـ٧ دولار في الشهر بيلغوا الموضوع ده.
- **ملفات `data/` بتتمسح مع كل نشر** (الخطة المجانية من غير disk). يعني الذاكرة الدائمة ممكن تضيع لو نُشر إصدار جديد. الحل بعدين: قاعدة بيانات مجانية (Postgres) أو تخزين خارجي.
- مفيش أدوات لسه (بحث في النت، تذكير بمواعيد، إرسال ملفات). النسخة دي بتتكلم وتفهم وبس.
- مفيش تحويل الرد لصوت (TTS) في النسخة دي.

## الخطوات الجاية المقترحة

1. ربط تذكيرات: «فكرني بكرة الساعة ٩» → جدولة رسايل.
2. بحث في النت وأدوات (مثل ما بيحصل هنا).
3. ذاكرة دائمة على Postgres بدل الملفات.

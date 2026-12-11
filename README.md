# Dukaan Saathi

An agentic AI stock assistant for kiranas (problem 5.1). Kiranas tie up 15–20% of working capital in dead stock while running out of fast movers. Dukaan Saathi learns from records the shop **already has** (distributor bills, khata pages, WhatsApp messages), so it's useful in the first week, with no billing system to adopt.

**Two hard boundaries, enforced in code ([lib/guardrails.ts](lib/guardrails.ts)) rather than in the prompt:**
1. Purchases never exceed the weekly cash budget the owner sets.
2. The owner approves every order. The agent and the morning cron can only create drafts.

## What it does

| | |
|---|---|
| **Reads photos** | Distributor bill → stock in + expiry dates. Khata page → customer credit. Shelf photo → counts. Gemini reads the image; a local-name matcher cross-checks every line, and the owner confirms the unsure ones (which teaches it the shop's own item names). |
| **Infers sales without a POS** | Velocity comes from the gaps between purchases, "khatam" / "20 bacha" reports and logged write-offs, de-seasonalized for festivals ([lib/forecast.ts](lib/forecast.ts)). |
| **Flags expiry risk** | First-expiry-first-out: how many units of each batch won't sell before expiry, what that's worth, and what to do (return on the distributor's next visit, discount, bundle, or pass to a neighbour who sells it faster). |
| **Plans reorders under a budget** | Two passes: first cover every item until its next delivery, then top up by priority (urgency, festival uplift, margin, past stock-outs). Items with stock at risk of expiry are held back. Perishables are capped at what sells before expiry ([lib/reorder.ts](lib/reorder.ts)). |
| **Holds back cash for khata** | 20% of outstanding customer credit is reserved, so the shop isn't caught short when a distributor wants cash. |
| **Festival-aware** | [data/festivals.json](data/festivals.json) applies category uplift (sweets ×3 before Diwali, pooja items before Karthigai Deepam…) in each festival's lead window. |
| **Agent (web + WhatsApp)** | A Gemini function-calling loop with 15 tools ([lib/agent/tools.ts](lib/agent/tools.ts)). It answers in Hindi, Hinglish, Kannada, Tamil or English, takes voice notes, and records stock and credit. It has no tool to approve or place orders, or to change the budget. |
| **Market on WhatsApp** | Owners buy, sell, accept requests, get directions and book a vehicle by tapping buttons and pick-lists ([lib/wa-commands.ts](lib/wa-commands.ts)). Each button carries a short command (`ACCEPT 7631`, `BOOK 7631 AUTO 268`) that also works typed, and runs as deterministic code, never the LLM. Changes need the linked owner number. The same 4-character codes show on the app's Market cards. |
| **Morning agent** | Vercel Cron at 07:00 IST drafts a reorder and sends a WhatsApp brief. The owner replies **YES/HAAN** to approve. Approval is deterministic code, never the LLM, and only works from the owner's registered number. |
| **Neighbour shops** | Joint orders for bulk slabs, and transfer offers for near-expiry stock. |
| **Following the money** | [/insights](app/insights/page.tsx) shows anonymized pincode-level demand for the next 7 days (minimum 3 opted-in shops). This is the product distributors and FMCG brands would pay for. |

## Architecture

```
Next.js 15 (App Router) on Vercel
├─ app/(shop)/…          mobile-first PWA: Today · Stock · Scan · Orders · Ask · Settings
├─ app/insights          distributor/brand view (aggregated)
├─ app/api/agent         web chat → agent
├─ app/api/telegram      Telegram bot webhook (same handler as WhatsApp; /setup registers it)
├─ app/api/whatsapp      Twilio webhook → approvals | photo ingest | agent (replies async via after())
├─ app/api/cron/daily-brief   scheduled agent (vercel.json)
├─ lib/agent/            Gemini tool loop with model fallback, deadlines and an audit trail (agent_runs)
├─ lib/forecast|reorder|guardrails|snapshot|cluster   deterministic core (unit-tested)
└─ lib/db/               Supabase store, or in-memory store when Supabase isn't configured
```

The LLM does the language work: reading messy bills, understanding "Surf ka chhota packet", talking to the owner. Numbers, budgets and approvals are deterministic code.

## Run locally

```bash
npm install
cp .env.example .env.local   # every key is optional
npm run dev                  # http://localhost:3000
npm test                     # 20 unit/integration tests
```

With no keys set it runs on in-memory demo data (three Koramangala kiranas with six weeks of synthetic history) and the "Try a sample bill" flow.

## Deploy to Vercel

1. **Supabase**: create a project, then open SQL Editor and run [0001_init.sql](supabase/migrations/0001_init.sql) followed by [0002_accounts.sql](supabase/migrations/0002_accounts.sql), [0003_marketplace.sql](supabase/migrations/0003_marketplace.sql) [0004_transport.sql](supabase/migrations/0004_transport.sql), [0005_telegram.sql](supabase/migrations/0005_telegram.sql), [0006_insights_consent.sql](supabase/migrations/0006_insights_consent.sql), [0007_wa_window.sql](supabase/migrations/0007_wa_window.sql), [0008_joint_orders.sql](supabase/migrations/0008_joint_orders.sql), [0009_upi_payments.sql](supabase/migrations/0009_upi_payments.sql) (UPI payments and porter accounts) [0010_privacy.sql](supabase/migrations/0010_privacy.sql) (consent records for the DPDP Act) and [0011_voice.sql](supabase/migrations/0011_voice.sql) (voice replies, five languages). Copy the project URL and the service-role (secret) key.
2. **Gemini**: create an API key at https://aistudio.google.com/apikey.
3. **Vercel**: import the GitHub repo (framework: Next.js, no build settings needed). Add the environment variables:
   - `GEMINI_API_KEY`; optionally `GEMINI_MODEL` (default `gemini-3.8-flash`) and `GEMINI_FALLBACK_MODELS`
   - `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (server-only; never prefix with `NEXT_PUBLIC_`)
   - `CRON_SECRET` (any long random string; Vercel Cron sends it automatically). It protects the morning brief and the daily retention job.
   - `PRIVACY_CONTACT_EMAIL` (and optionally `PRIVACY_CONTACT_NAME`): shown on `/privacy` as the grievance contact. Required before real users sign up; see [docs/DPDP.md](docs/DPDP.md).
   - For data kept in India: `GOOGLE_CLOUD_PROJECT` (+ `GOOGLE_CLOUD_LOCATION`, default `asia-south1`, and `GOOGLE_APPLICATION_CREDENTIALS_JSON`) to run Gemini on Vertex AI instead of an API key. If you stay on `GEMINI_API_KEY`, use a paid-tier key.
   - `SESSION_SECRET` (any long random string; signs login cookies)
4. Deploy. The first visit seeds the demo shops. Deploys run from GitHub Actions: pull requests get a tested preview and auto-merge, and `main` goes to production with smoke tests and rollback. See [docs/CI-CD.md](docs/CI-CD.md) for the secrets and settings it needs.
5. **WhatsApp (optional)**: in the Twilio Console, open Messaging → Try it out → WhatsApp sandbox. Set "When a message comes in" to `https://<app>.vercel.app/api/whatsapp` (POST). Add `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_WHATSAPP_FROM` in Vercel, then save the owner's number in the app's Settings and join the sandbox from that phone.
6. **Telegram (optional, easiest for alerts)**: in Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token into `TELEGRAM_BOT_TOKEN`. Run `supabase/migrations/0005_telegram.sql` if you use Supabase. Deploy, then run `curl -X POST -H "Authorization: Bearer <CRON_SECRET>" https://<app>.vercel.app/api/telegram/setup` once to register the webhook (the secret goes in a header so it stays out of logs). In the app, Settings → Telegram → Open Telegram → Start links the owner's chat. The morning brief and market alerts go to Telegram when it's linked, otherwise WhatsApp. Locally, run a tunnel (`ngrok http 3000`) and call the setup URL through it.

Notes
- Vercel Hobby allows one cron run per day, which is enough for the morning brief.
- API routes set `maxDuration = 60`. The agent stops starting new steps after 40s and gives up on model calls at 52s, falling back across Gemini models when one is overloaded.
- Photos are downscaled in the browser before upload, to stay under Vercel's 4.5 MB request limit.

## Accounts and real shops

- **Sign up** at `/signup`: username and password, then shop name, PIN code, weekly budget, language and suppliers. Passwords are scrypt-hashed with a per-user salt; sessions are HMAC-signed cookies ([lib/auth.ts](lib/auth.ts)).
- **Day 1**: a new shop sees a getting-started checklist. The first scanned bill adds stock and expiry dates; forecasts start from catalog priors and sharpen with every bill and update.
- **WhatsApp buttons**: buttons and lists are Twilio Content API messages (`twilio/quick-reply`, `twilio/list-picker`), which WhatsApp allows without template approval inside the 24 hours after the owner's last message. Outside that window WhatsApp only delivers an approved template: create one in Twilio Content Template Builder with a single variable `{{1}}`, get it approved, and put its SID in `TWILIO_NOTIFY_TEMPLATE_SID`; the morning brief and alerts are then sent through it (flattened to one paragraph). Without it, those messages are not sent on WhatsApp (link Telegram instead). Inside the window, anything Twilio refuses goes out as text with the commands to type, for example "reply *ACCEPT 7631*". If buttons are accepted by Twilio but never reach the phone (check Monitor → Logs → Messaging), set `WHATSAPP_BUTTONS=false` to send everything as text. Typed commands: `MENU`, `DEALS`, `MYDEALS`, `SELLMENU`, `BUY <code> <qty>`, `ACCEPT`/`DECLINE`/`CANCEL <code>`, `SELL <code> <qty> <price>`, `UNLIST <code>`, `ROUTE <code>`, `VAN <code>`, `BOOK <code> <BIKE|AUTO|ACE|PICKUP|TRUCK> <price> [HELP]`, `TRACK <code>`, `CANCEL VAN <code>`.
- **WhatsApp linking**: Settings → Link WhatsApp issues a 6-digit code; the owner sends `LINK 123456` from their phone. Only a linked number can approve orders by replying YES/HAAN.
- **Neighbours** are grouped by PIN code. Demo shops (`is_demo`) are separate: anyone can open them from the landing page, and "Reset demo data" only ever replaces demo shops.

## Before using with real shops

- Add password reset and, ideally, phone OTP login. Login attempts are rate-limited per server instance only.
- Set `WHATSAPP_DEMO_FALLBACK=false` so unknown numbers can't talk to a demo shop.
- Verify the lunar festival dates (marked `approx`) each year.
- Grow the catalog ([data/catalog.ts](data/catalog.ts), ~60 SKUs today) from real distributor price lists; shops also add items and aliases as they scan.

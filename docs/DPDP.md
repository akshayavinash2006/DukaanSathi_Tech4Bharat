# DPDP compliance

How Dukaan Saathi handles personal data under India's Digital Personal Data Protection Act, 2023 and the DPDP Rules, 2025. Most fiduciary duties (notice, consent, security, breach reporting, retention, rights) apply from **13 May 2027**. Until then the IT Act s.43A and the SPDI Rules apply, and they already require a published privacy policy.

This is an engineering record, not legal advice. Have counsel review it before launch.

## What the code does

| Duty | Where |
|---|---|
| Standalone notice: itemised data, purpose, processors, retention, rights, contact (s.5, Rule 3) | [`/privacy`](../app/privacy/page.tsx), content in [`lib/privacy.ts`](../lib/privacy.ts) |
| Consent before collection, with the notice version and time recorded (s.6) | Both sign-ups ([`signup`](../app/api/auth/signup/route.ts), [`signup-porter`](../app/api/auth/signup-porter/route.ts)); columns from [`0010_privacy.sql`](../supabase/migrations/0010_privacy.sql) |
| Adults only (s.9) | 18+ declaration at both sign-ups |
| Access: download my data (s.11) | `GET /api/account`, Settings → Your data, porter page |
| Correction (s.12) | Settings: name, shop, location; khata per customer (`DELETE /api/credit`) |
| Erasure and withdrawal of consent (s.6(4), s.8(7), s.12) | `DELETE /api/account` (password again). Refused while a payment or delivery with another party is open. Porters' details are removed from shops' records. |
| Narrower consents | Neighbour sharing and distributor insights are both off until the owner turns them on; WhatsApp/Telegram can be unlinked |
| Retention limits (Rule 8) | Daily job [`/api/cron/retention`](../app/api/cron/retention/route.ts): bot logs after 395 days (Rule 8(3) asks for at least a year), bill photos after 90 days |
| Data minimisation | Strangers messaging the demo bot are answered but their text isn't stored; porters' phone, vehicle number and UPI ID stay hidden until booked |
| Security (s.8(5), Rule 6) | RLS on every table with no public policies, private photo bucket, scrypt passwords, httpOnly signed cookies, webhook signatures, password re-check for UPI changes and deletion |
| Voice (notice version 2026-12-10) | Recordings are never stored: [`lib/ai/speech.ts`](../lib/ai/speech.ts) transcribes in memory and only the text reaches the bot log. Spoken WhatsApp replies (our generated audio, not the owner's voice) sit in the private `voice-replies` bucket only until Twilio's delivery report deletes them ([`/api/voice/clip/status`](../app/api/voice/clip/status/route.ts)); leftovers are swept after 1 hour and by the daily job. Existing owners must accept the new notice (banner, or `AGREE` on the bots) before voice works. Voice can't approve orders. Owners can turn voice replies off (Settings, `VOICE OFF`). |
| Processors kept to purpose, data in India where possible (s.8(2), s.16) | Gemini on Vertex AI `asia-south1` when `GOOGLE_CLOUD_PROJECT` is set; road routing only when `OSRM_URL` is set |

To change what the notice says, edit `lib/privacy.ts` and bump `NOTICE_VERSION`.

## Processors

| Processor | Data | Region | Action needed |
|---|---|---|---|
| Google Gemini | Photos, voice notes, chat text, khata names | Vertex AI: `asia-south1`. API key: global | Use Vertex AI, or a **paid-tier** API key (the unpaid tier may use prompts to improve Google's products). Accept Google Cloud's data processing terms. |
| Google Gemini speech (Live API, TTS, transcription) | Owner's voice (streamed or a voice note), reply text | Global: the Live API's browser tokens need the Gemini API key, not Vertex | **Paid-tier key only.** Live talk is turned off without `GEMINI_API_KEY` (and with `GEMINI_LIVE=false`); voice notes and spoken replies still go through Gemini. |
| Supabase | All records, bill photos | Project region | Pick the Mumbai (`ap-south-1`) region. Accept Supabase's DPA. |
| Vercel | Requests, logs | Function region | Set the function region to Mumbai (`bom1`). Accept Vercel's DPA. |
| Twilio | WhatsApp numbers, messages, media | US | Accept Twilio's DPA. Turn on media deletion or set a short media retention. |
| Telegram | Chat IDs, messages | Telegram | Telegram offers no DPA; it's listed in the notice. Make WhatsApp the default for owners who prefer it. |
| OSRM (optional) | Shop and porter coordinates | Wherever you host it | Self-host, or don't set `OSRM_URL`. |

## Retention

| Record | Kept for |
|---|---|
| Account, shop, stock, orders, khata, payments | Until the account is deleted |
| Bot conversation logs (`agent_runs`) | 395 days |
| Original bill/khata photos | 90 days (what was read stays) |
| Owner's voice recordings | Never stored (transcribed in memory) |
| Spoken WhatsApp reply clips (`voice-replies` bucket) | Until WhatsApp has them; swept after 1 hour, daily job at the latest |
| Stranger messages to the demo bot | Not stored |
| UTRs already used (`payment_utrs`) | Kept, to stop the same bank reference being reused for another payment |
| Server logs (Vercel) | Vercel plan default. **Rule 6 asks for at least a year:** set up a log drain to storage you keep for 12+ months. |

## Breach response (Rule 7)

1. **Contain.** Rotate `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET` (logs everyone out), `CRON_SECRET`, Twilio/Telegram tokens and the Gemini key as relevant.
2. **Tell the Data Protection Board without delay**: what happened, when, where, how many people, likely impact.
3. **Tell each affected person without delay**, in plain language, on their linked WhatsApp/Telegram (`lib/notify.ts`): what happened, likely consequences, what we did, what they can do, and who to contact.
4. **Within 72 hours, send the Board the detailed report**: facts, cause, who was responsible if known, mitigation, steps against recurrence, and the notices sent.
5. Keep a record of the incident and every notice.

## Still to do (not code)

- Set `PRIVACY_CONTACT_EMAIL` to a real, monitored inbox. `/privacy` shows a red warning until it's set.
- Sign or accept the processor DPAs above, and choose Indian regions.
- Publish terms of service saying the shop collects its customers' khata and Dukaan Saathi processes it on the shop's behalf.
- Set up a 12-month log drain, and logging of who reads personal data for support.
- Translate the full notice into Hindi, Kannada, Tamil and Telugu (s.5(3) lets people read it in English or any Eighth Schedule language). Only the voice section is translated so far.
- Process for nominations (s.14) and grievances answered within 30 days (`GRIEVANCE_DAYS`; the Rule 14 ceiling is 90).
- Existing accounts created before notice version `2026-12-09` have no consent record: ask them to agree to the notice on their next login.
- Distributor insights pool at least 3 shops. Consider 5+ and small random noise before selling the data.
- The new Settings → Your data strings are in English and Hindi; the notice itself is English only. Add Hindi (and Kannada and Tamil, which the bot speaks).

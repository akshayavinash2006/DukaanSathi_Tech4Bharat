-- Voice: speak and listen in English, Hindi, Kannada, Tamil and Telugu.
-- Safe to run on a database that already has 0001–0010.

-- The five languages the app, the bots and voice support (lib/lang.ts).
alter table shops drop constraint if exists shops_language_check;
alter table shops add constraint shops_language_check check (language in ('en', 'hi', 'kn', 'ta', 'te'));

-- Speak replies back when the owner talks to Saathi. On unless the owner turns it off.
alter table shops add column if not exists voice_replies boolean not null default true;

-- Spoken bot replies (MP3) waiting for WhatsApp to fetch them. Private: only the server's
-- service-role key reads it, through a signed, expiring link. Never holds the owner's own
-- recordings, which are not stored at all. Cleared by the delivery report and the retention job.
insert into storage.buckets (id, name, public) values ('voice-replies', 'voice-replies', false)
on conflict (id) do nothing;

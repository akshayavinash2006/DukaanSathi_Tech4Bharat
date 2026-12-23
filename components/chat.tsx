"use client";

import { AudioLines, Loader2, Mic, Send, Sparkles, Square, Volume2, Wrench } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { pick } from "@/lib/lang";
import type { Lang } from "@/lib/types";
import { MAPS_LINK, safeMapsHref } from "@/lib/maps-link";
import { cn } from "@/lib/util";
import dynamic from "next/dynamic";
import type { WaRow } from "@/lib/wa-reply";
import { ReplyActions } from "./reply-actions";
import type { LiveTurn } from "./voice-live";

// The live talk panel carries the Gemini SDK: load it only when the owner taps Talk.
const VoiceLive = dynamic(() => import("./voice-live").then((m) => m.VoiceLive), { ssr: false });

interface Msg {
  role: "user" | "assistant";
  text: string;
  steps?: { tool: string; result: string }[];
  orderIds?: string[];
  /** Server signature on an assistant reply; history without it is ignored by /api/agent. */
  sig?: string;
  /** The exact reply text the signature covers, when what's shown differs (voice "Heard:" line removed). */
  raw?: string;
  /** A local error bubble: shown, never sent back to the model as something it said. */
  error?: boolean;
  /** Buttons under this reply. Each id is a command run by /api/command, never by the AI. */
  actions?: WaRow[];
  /** A button tap or its result: shown, never sent to the model (it can hold a pickup OTP). */
  tap?: boolean;
  /** Language to speak this reply in. */
  lang?: Lang;
}

export interface VoiceOptions {
  /** Owner has accepted the notice that covers voice (always true on demo shops). */
  allowed: boolean;
  /** Live talk (Gemini Live API) is set up on this server. */
  live: boolean;
}

const INLINE = new RegExp(`(${MAPS_LINK.source}|\\*\\*[^*]+\\*\\*|\\*[^*\\s][^*]*\\*)`, "g");

/** Bold (**x** or *x*) and Google Maps links inside a line, as React nodes. Never injects HTML. */
function inline(s: string): React.ReactNode[] {
  return s.split(INLINE).map((part, i) =>
    part.search(MAPS_LINK) === 0 ? (
      <a key={i} href={safeMapsHref(part)} target="_blank" rel="noreferrer" className="font-semibold text-brand underline">
        Google Maps
      </a>
    ) : /^\*\*[^*]+\*\*$/.test(part) || /^\*[^*\s][^*]*\*$/.test(part) ? <strong key={i}>{part.replace(/^\*+|\*+$/g, "")}</strong> : part,
  );
}

/** Minimal rendering for the model's replies: paragraphs, bullet lists and bold. */
function RichText({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  let list: { indent: boolean; text: string }[] = [];
  const flush = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={blocks.length} className="my-1 space-y-1">
        {list.map((li, i) => (
          <li key={i} className={cn("flex gap-2", li.indent && "pl-5")}>
            <span className="text-ink-3">•</span>
            <span>{inline(li.text)}</span>
          </li>
        ))}
      </ul>,
    );
    list = [];
  };
  for (const line of text.split("\n")) {
    const bullet = line.match(/^(\s*)(?:[*\-•]|\d+\.)\s+(.*)$/);
    if (bullet) {
      list.push({ indent: bullet[1].length >= 2, text: bullet[2] });
      continue;
    }
    flush();
    if (line.trim()) blocks.push(<p key={blocks.length}>{inline(line)}</p>);
    else if (blocks.length) blocks.push(<div key={blocks.length} className="h-2" />);
  }
  flush();
  return <div className="space-y-0.5">{blocks}</div>;
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = rej;
    r.readAsDataURL(b);
  });
}

export function Chat({ suggestions, aiEnabled, shopId, lang, voice }: { suggestions: string[]; aiEnabled: boolean; shopId: string; lang: Lang; voice: VoiceOptions }) {
  const storeKey = `dukaan-chat:${shopId}`;
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  // Latest typed text, for the voice recorder's stop handler (its closure would see an old value).
  const inputRef = useRef("");
  inputRef.current = input;

  // Keep the conversation for this tab session, so leaving the Ask tab doesn't wipe it.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storeKey);
      if (saved) setMsgs(JSON.parse(saved) as Msg[]);
    } catch {
      /* storage blocked: start empty */
    }
  }, [storeKey]);
  useEffect(() => {
    try {
      if (msgs.length) sessionStorage.setItem(storeKey, JSON.stringify(msgs.slice(-30)));
    } catch {
      /* storage full or blocked */
    }
  }, [msgs, storeKey]);
  const [busy, setBusy] = useState(false);
  // Set at once on a tap, so a quick double tap can't run a command twice.
  const tapping = useRef(false);
  const [recording, setRecording] = useState(false);
  const [live, setLive] = useState(false);
  const [playing, setPlaying] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canVoice = aiEnabled && voice.allowed;

  /** Plays a signed assistant reply aloud (server-side Gemini TTS, WAV). */
  async function speak(i: number, m: Msg) {
    if (!m.sig) return;
    audioRef.current?.pause();
    setPlaying(i);
    try {
      const res = await fetch("/api/voice/speak", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: m.raw ?? m.text, sig: m.sig, lang: m.lang ?? lang }) });
      if (!res.ok || res.status === 204) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = audio.onerror = () => {
        URL.revokeObjectURL(url);
        setPlaying((p) => (p === i ? null : p));
      };
      await audio.play();
    } catch {
      setPlaying((p) => (p === i ? null : p));
    }
  }

  function addLiveTurn(turn: LiveTurn) {
    setMsgs((m) => [
      ...m,
      ...(turn.heard.trim() ? [{ role: "user" as const, text: `🎙️ ${turn.heard.trim()}` }] : []),
      ...(turn.said.trim() ? [{ role: "assistant" as const, text: turn.said.trim(), orderIds: turn.orderIds, actions: turn.actions }] : []),
    ]);
  }
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [msgs, busy]);

  async function send(text: string, audio?: { base64: string; mimeType: string }) {
    if (busy || (!text.trim() && !audio)) return;
    const history = msgs
      .filter((m) => !m.error && !m.tap)
      .slice(-8)
      .map((m) => ({ role: m.role, text: m.raw ?? m.text, sig: m.sig }));
    setMsgs((m) => [...m, { role: "user", text: audio ? "🎤 Voice note" : text }]);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: text, history, audio }) });
      // A platform timeout returns an HTML page, not JSON: show a plain message instead of a parse error.
      const data = await res.json().catch(() => ({ error: res.status === 504 ? "That took too long. Please try again." : "Something went wrong. Please try again." }));
      if (!res.ok) throw new Error(data.error ?? "Something went wrong");
      const heard: string | null = data.heard ?? null;
      const reply: Msg = { role: "assistant", text: data.text, sig: data.sig, steps: data.steps, orderIds: data.orderIds, actions: data.actions, lang: data.lang };
      let index = 0;
      setMsgs((m) => {
        // For a voice note, keep what was heard as the user's turn, so later questions have context.
        const next = heard ? m.map((x, i) => (i === m.length - 1 && x.role === "user" ? { ...x, text: `🎤 ${heard}` } : x)) : m;
        index = next.length;
        return [...next, reply];
      });
      // Spoken in, spoken out (the owner can turn this off in Settings).
      if (data.speak) void speak(index, reply);
    } catch (e) {
      setMsgs((m) => [...m, { role: "assistant", text: `⚠️ ${(e as Error).message}`, error: true }]);
    } finally {
      setBusy(false);
    }
  }

  /** Runs a tapped button. Works during live Talk too. */
  async function tap(a: WaRow) {
    if (tapping.current) return;
    tapping.current = true;
    setBusy(true);
    setMsgs((m) => [...m, { role: "user", text: a.title, tap: true }]);
    try {
      const res = await fetch("/api/command", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: a.id }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
      setMsgs((m) => [...m, { role: "assistant", text: data.text, actions: data.actions, tap: true }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: "assistant", text: `⚠️ ${(e as Error).message}`, error: true }]);
    } finally {
      tapping.current = false;
      setBusy(false);
    }
  }

  async function toggleMic() {
    if (recording) {
      recRef.current?.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = ["audio/webm", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
      const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      chunksRef.current = [];
      rec.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
        if (blob.size < 1000) return;
        await send(inputRef.current, { base64: await blobToBase64(blob), mimeType: (rec.mimeType || "audio/webm").split(";")[0] });
      };
      recRef.current = rec;
      rec.start();
      setRecording(true);
      setTimeout(() => rec.state === "recording" && rec.stop(), 60_000);
    } catch {
      alert("Microphone not available. Check browser permissions.");
    }
  }

  return (
    <div className="flex min-h-[calc(100dvh-10rem)] flex-col">
      <div className="flex-1 space-y-3">
        {msgs.length === 0 && (
          <div className="rise flex flex-col items-center pt-10 text-center">
            <div className="relative">
                            <span className="btn-glow relative grid h-16 w-16 place-items-center rounded-md text-brand-ink">
                <Sparkles className="h-7 w-7" />
              </span>
            </div>
            <h1 className="mt-5 text-2xl font-semibold tracking-tight">{pick(lang, { en: "How can I help?", hi: "मैं कैसे मदद करूँ?", kn: "ನಾನು ಹೇಗೆ ಸಹಾಯ ಮಾಡಲಿ?", ta: "நான் எப்படி உதவலாம்?", te: "నేను ఎలా సహాయం చేయగలను?" })}</h1>
            <p className="mt-1 text-sm text-ink-3">{t("chat_hint", lang)}</p>
            {!aiEnabled && <p className="mt-3 rounded-xl bg-warning-soft px-3 py-2 text-sm text-warning-text">Set GEMINI_API_KEY to enable the agent</p>}
            <div className="mt-8 grid w-full grid-cols-2 gap-2">
              {suggestions.map((s, i) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="rise lift rounded-2xl paper px-3 py-3 text-left text-sm text-ink-2 hover:text-ink"
                  style={{ ["--d" as string]: `${80 + i * 40}ms` }}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
            <div
              className={cn(
                "rise max-w-[88%] px-4 py-3 text-[15px] leading-relaxed",
                m.role === "user" ? "rounded-md border-2 border-ink bg-brand font-medium text-brand-ink shadow-[3px_3px_0_0_var(--ink)]" : "rounded-md paper",
              )}
            >
              {m.role === "assistant" ? <RichText text={m.text} /> : <div className="whitespace-pre-wrap">{m.text}</div>}
              {m.steps && m.steps.length > 0 && (
                <details className="mt-2 text-xs text-ink-3">
                  <summary className="flex cursor-pointer list-none items-center gap-1">
                    <Wrench className="h-3 w-3" /> {m.steps.map((s) => s.tool.replace(/_/g, " ")).join(" → ")}
                  </summary>
                  <ul className="mt-1 space-y-1">
                    {m.steps.map((s, j) => (
                      <li key={j} className="break-all font-mono text-[11px]">
                        {s.tool}: {s.result.slice(0, 220)}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {m.role === "assistant" && m.sig && canVoice && (
                <button type="button" onClick={() => speak(i, m)} className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-ink-3 hover:text-ink" aria-label={t("voice_play", lang)}>
                  {playing === i ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Volume2 className="h-3.5 w-3.5" />} {t("voice_play", lang)}
                </button>
              )}
              {m.orderIds && m.orderIds.length > 0 && (
                <Link href="/orders" className="mt-3 inline-block rounded-md bg-brand-soft px-3 py-1.5 text-sm font-semibold text-brand">
                  {pick(lang, { en: "Review draft order →", hi: "ड्राफ्ट ऑर्डर देखें →", kn: "ಡ್ರಾಫ್ಟ್ ಆರ್ಡರ್ ನೋಡಿ →", ta: "டிராஃப்ட் ஆர்டரைப் பாருங்கள் →", te: "డ్రాఫ్ట్ ఆర్డర్ చూడండి →" })}
                </Link>
              )}
              {m.role === "assistant" && m.actions && m.actions.length > 0 && <ReplyActions actions={m.actions} disabled={busy || recording} onTap={tap} />}
            </div>
          </div>
        ))}
        {busy && (
          <div className="flex w-fit items-center gap-1.5 rounded-md paper px-4 py-3.5" aria-label="thinking…">
            {[0, 150, 300].map((d) => (
              <span key={d} className="h-2 w-2 animate-bounce rounded-full bg-ink-3" style={{ animationDelay: `${d}ms` }} />
            ))}
          </div>
        )}
        <div ref={endRef} />
      </div>

      {live ? (
        <VoiceLive
          lang={lang}
          onTurn={addLiveTurn}
          onClose={(error) => {
            setLive(false);
            if (error) setMsgs((m) => [...m, { role: "assistant", text: `⚠️ ${error}`, error: true }]);
          }}
        />
      ) : (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="sticky bottom-24 mt-4 flex items-center gap-2 rounded-md dock p-2"
      >
        {voice.live && (
          <button
            type="button"
            onClick={() => {
              audioRef.current?.pause();
              setLive(true);
            }}
            disabled={busy || recording || !canVoice}
            aria-label={t("voice_talk", lang)}
            className="inline-flex h-10 shrink-0 items-center gap-1 rounded-2xl bg-surface-3 px-2.5 text-sm font-semibold text-ink-2 disabled:opacity-40"
          >
            <AudioLines className="h-4 w-4" /> <span className="hidden min-[380px]:inline">{t("voice_talk", lang)}</span>
          </button>
        )}
        <button
          type="button"
          onClick={toggleMic}
          disabled={busy || !canVoice}
          aria-label={recording ? "Stop recording" : "Record voice note"}
          className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-2xl transition", recording ? "pulse-dot bg-critical text-white" : "bg-surface-3 text-ink-2")}
        >
          {recording ? <Square className="h-4 w-4" /> : <Mic className="h-5 w-5" />}
        </button>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={
            recording
              ? pick(lang, { en: "Recording… tap ■ to send", hi: "रिकॉर्ड हो रहा है… भेजने के लिए ■ दबाएं", kn: "ರೆಕಾರ್ಡ್ ಆಗುತ್ತಿದೆ… ಕಳುಹಿಸಲು ■ ಒತ್ತಿ", ta: "பதிவாகிறது… அனுப்ப ■ அழுத்துங்கள்", te: "రికార్డ్ అవుతోంది… పంపడానికి ■ నొక్కండి" })
              : pick(lang, { en: "e.g. Surf ka chhota packet khatam", kn: "ಉದಾ. Surf ಸಣ್ಣ ಪ್ಯಾಕೆಟ್ ಖಾಲಿ", ta: "எ.கா. Surf சின்ன பாக்கெட் தீர்ந்தது", te: "ఉదా. Surf చిన్న ప్యాకెట్ అయిపోయింది" })
          }
          className="min-w-0 flex-1 bg-transparent px-1 outline-none placeholder:text-ink-3"
        />
        <button type="submit" disabled={busy || !input.trim()} aria-label="Send" className="btn-glow grid h-10 w-10 shrink-0 place-items-center rounded-2xl text-brand-ink disabled:opacity-30 disabled:shadow-none">
          <Send className="h-4 w-4" />
        </button>
      </form>
      )}
    </div>
  );
}

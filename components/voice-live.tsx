"use client";

import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai";
import { Loader2, Mic, PhoneOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import type { Lang } from "@/lib/types";
import { cn } from "@/lib/util";
import type { WaRow } from "@/lib/wa-reply";

// Live voice conversation with Saathi (Gemini Live API). The browser streams the microphone to
// Google with a one-time token from /api/voice/live-token and plays the spoken answer.
// Tools run on our server (/api/voice/tool). Each turn is logged as text (/api/voice/turn);
// audio is never recorded or uploaded to us. Listening stops when the owner taps End, after a
// minute of silence, or when the session's time runs out.

const IN_RATE = 16_000;
const OUT_RATE = 24_000;
const SILENCE_MS = 60_000;

/** Collects mic samples into ~100 ms chunks of 16-bit PCM and posts them to the page. */
const WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let peak = 0;
    for (let i = 0; i < ch.length; i++) {
      const v = Math.max(-1, Math.min(1, ch[i]));
      peak = Math.max(peak, Math.abs(v));
      this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.buf.length) { this.port.postMessage({ pcm: this.buf.buffer, peak }, [this.buf.buffer]); this.buf = new Int16Array(1600); this.n = 0; peak = 0; }
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
`;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64Pcm(b64: string): Float32Array<ArrayBuffer> {
  const bin = atob(b64);
  const view = new DataView(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) view.setUint8(i, bin.charCodeAt(i));
  const out = new Float32Array(bin.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

export interface LiveTurn {
  heard: string;
  said: string;
  orderIds: string[];
  /** Buttons from the tools used in this turn. */
  actions: WaRow[];
}

type Phase = "connecting" | "listening" | "speaking" | "error";

export function VoiceLive({ lang, onTurn, onClose }: { lang: Lang; onTurn: (t: LiveTurn) => void; onClose: (error?: string) => void }) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [caption, setCaption] = useState({ heard: "", said: "" });
  const cleanup = useRef<() => void>(() => {});
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const turnRef = useRef(onTurn);
  turnRef.current = onTurn;

  useEffect(() => {
    let ended = false;
    let session: Session | null = null;
    let stream: MediaStream | null = null;
    let micCtx: AudioContext | null = null;
    let outCtx: AudioContext | null = null;
    let playAt = 0;
    const playing = new Set<AudioBufferSourceNode>();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let lastActivity = Date.now();
    let liveSession = "";
    const turn: LiveTurn = { heard: "", said: "", orderIds: [], actions: [] };

    const stopPlayback = () => {
      for (const src of playing) src.stop();
      playing.clear();
      playAt = 0;
    };

    // `notify` is false when React unmounts us (including Strict Mode's test unmount in development).
    const end = (error?: string, notify = true) => {
      if (ended) return;
      ended = true;
      timers.forEach(clearTimeout);
      stopPlayback();
      try {
        session?.close();
      } catch {
        /* already closed */
      }
      stream?.getTracks().forEach((tr) => tr.stop());
      micCtx?.close().catch(() => {});
      outCtx?.close().catch(() => {});
      if (notify) closeRef.current(error);
    };
    cleanup.current = () => end();

    const flushTurn = () => {
      if (!turn.heard.trim() && !turn.said.trim()) return;
      const done = { ...turn, orderIds: [...turn.orderIds] };
      turnRef.current(done);
      fetch("/api/voice/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: liveSession, heard: done.heard, said: done.said }) }).catch(() => {});
      turn.heard = "";
      turn.said = "";
      turn.orderIds = [];
      turn.actions = [];
      setCaption({ heard: "", said: "" });
    };

    const play = (b64: string) => {
      if (!outCtx) return;
      const samples = fromBase64Pcm(b64);
      const buf = outCtx.createBuffer(1, samples.length, OUT_RATE);
      buf.copyToChannel(samples, 0);
      const src = outCtx.createBufferSource();
      src.buffer = buf;
      src.connect(outCtx.destination);
      playAt = Math.max(playAt, outCtx.currentTime);
      src.start(playAt);
      playAt += buf.duration;
      playing.add(src);
      setPhase("speaking");
      src.onended = () => {
        playing.delete(src);
        if (!playing.size && !ended) setPhase("listening");
      };
    };

    const runTools = async (calls: { id?: string; name?: string; args?: Record<string, unknown> }[]) => {
      const functionResponses = [];
      for (const c of calls) {
        let response: Record<string, unknown>;
        try {
          const res = await fetch("/api/voice/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: liveSession, name: c.name, args: c.args ?? {} }) });
          const data = await res.json().catch(() => ({}));
          response = res.ok ? data.result : { error: data.error ?? "Tool failed" };
          if (Array.isArray(data.orderIds)) turn.orderIds.push(...data.orderIds);
          // Like the chat agent: the last tool with buttons wins.
          if (Array.isArray(data.actions) && data.actions.length) turn.actions = data.actions;
        } catch {
          response = { error: "Tool failed" };
        }
        functionResponses.push({ id: c.id, name: c.name, response });
      }
      if (!ended) session?.sendToolResponse({ functionResponses });
    };

    const onMessage = (m: LiveServerMessage) => {
      lastActivity = Date.now();
      if (m.toolCall?.functionCalls?.length) void runTools(m.toolCall.functionCalls);
      const sc = m.serverContent;
      if (!sc) return;
      if (sc.interrupted) stopPlayback();
      if (sc.inputTranscription?.text) {
        turn.heard += sc.inputTranscription.text;
        setCaption((c) => ({ ...c, heard: turn.heard }));
      }
      if (sc.outputTranscription?.text) {
        turn.said += sc.outputTranscription.text;
        setCaption((c) => ({ ...c, said: turn.said }));
      }
      for (const p of sc.modelTurn?.parts ?? []) if (p.inlineData?.data && p.inlineData.mimeType?.startsWith("audio/")) play(p.inlineData.data);
      if (sc.turnComplete) flushTurn();
    };

    (async () => {
      try {
        const res = await fetch("/api/voice/live-token", { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? t("voice_unavailable", lang));
        liveSession = data.session;
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).catch(() => {
          throw new Error(t("voice_micBlocked", lang));
        });
        if (ended) return end();
        micCtx = new AudioContext({ sampleRate: IN_RATE });
        outCtx = new AudioContext({ sampleRate: OUT_RATE });
        const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
        await micCtx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);

        const ai = new GoogleGenAI({ apiKey: data.token, httpOptions: { apiVersion: "v1alpha" } });
        session = await ai.live.connect({
          model: data.model,
          // The token locks the real config on Google's side; this only states what we expect.
          config: { responseModalities: [Modality.AUDIO] },
          callbacks: {
            onmessage: onMessage,
            onerror: () => end(t("voice_unavailable", lang)),
            onclose: () => end(),
          },
        });
        if (ended) return end();

        const node = new AudioWorkletNode(micCtx, "pcm-capture");
        node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; peak: number }>) => {
          if (ended) return;
          if (e.data.peak > 0.05) lastActivity = Date.now();
          session?.sendRealtimeInput({ audio: { data: toBase64(e.data.pcm), mimeType: `audio/pcm;rate=${IN_RATE}` } });
        };
        micCtx.createMediaStreamSource(stream).connect(node);
        setPhase("listening");

        timers.push(setTimeout(() => end(), Number(data.maxMs) || 600_000));
        const idle = () => {
          if (ended) return;
          if (Date.now() - lastActivity > SILENCE_MS && !playing.size) return end();
          timers.push(setTimeout(idle, 5_000));
        };
        timers.push(setTimeout(idle, 5_000));
      } catch (e) {
        setPhase("error");
        end((e as Error).message || t("voice_unavailable", lang));
      }
    })();

    return () => end(undefined, false);
  }, [lang]);

  return (
    <div role="dialog" aria-label={t("voice_talk", lang)} className="rise sticky bottom-24 mt-4 rounded-md dock p-4">
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "grid h-12 w-12 shrink-0 place-items-center rounded-full border-2 border-ink",
            phase === "listening" ? "pulse-dot bg-critical text-white" : phase === "speaking" ? "bg-brand text-brand-ink" : "bg-surface-3 text-ink-2",
          )}
        >
          {phase === "connecting" ? <Loader2 className="h-5 w-5 animate-spin" /> : <Mic className="h-5 w-5" />}
        </span>
        <div className="min-w-0 flex-1" aria-live="polite">
          <p className="text-sm font-semibold">{phase === "connecting" ? t("voice_connecting", lang) : phase === "speaking" ? t("voice_speaking", lang) : t("voice_listening", lang)}</p>
          {caption.heard && <p className="truncate text-sm text-ink-2">🎤 {caption.heard}</p>}
          {caption.said && <p className="line-clamp-2 text-sm text-ink-3">{caption.said}</p>}
        </div>
        <button type="button" onClick={() => cleanup.current()} className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-2xl bg-critical px-3 text-sm font-semibold text-white">
          <PhoneOff className="h-4 w-4" /> {t("voice_end", lang)}
        </button>
      </div>
      <p className="mt-3 text-xs text-ink-3">{t("voice_onlyWhileOn", lang)}</p>
    </div>
  );
}

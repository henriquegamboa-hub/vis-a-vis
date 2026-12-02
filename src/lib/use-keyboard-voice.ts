import { useEffect, useRef, useState } from "react";
import {
  beginContext,
  beginMic,
  createPhraseSegmenter,
  isAudible,
  recordPcm,
  startPcmCapture,
} from "@/lib/record-pcm";
import { ensureLocalModel, localFailureMessage, transcribeFrench } from "@/lib/voice-local";

export type VoicePhase = "idle" | "loading" | "listening" | "transcribing";
export type VoiceMode = "once" | "continuous";

export type VoiceDraft = {
  read(): string;
  write(value: string): void;
};

function joinSpeech(prefix: string, spoken: string): string {
  const extra = spoken.trim().replace(/\s+/g, " ");
  if (!extra) return prefix;
  if (!prefix) return extra;
  return /\s$/.test(prefix) ? `${prefix}${extra}` : `${prefix} ${extra}`;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Saisie vocale du clavier : Whisper, dans l’application. */
export function useKeyboardVoice(draft: VoiceDraft) {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [mode, setMode] = useState<VoiceMode | null>(null);
  const [status, setStatus] = useState("");
  const draftRef = useRef(draft);
  const phaseRef = useRef<VoicePhase>("idle");
  const modeRef = useRef<VoiceMode | null>(null);
  const sessionRef = useRef(0);
  const recordAbortRef = useRef<AbortController | null>(null);
  const localBusyRef = useRef(false);
  const localTicketRef = useRef(0);

  draftRef.current = draft;

  function movePhase(next: VoicePhase) {
    phaseRef.current = next;
    setPhase(next);
  }

  function becomeIdle() {
    modeRef.current = null;
    setMode(null);
    movePhase("idle");
  }

  useEffect(() => {
    return () => {
      sessionRef.current += 1;
      recordAbortRef.current?.abort();
    };
  }, []);

  function appendHeard(text: string) {
    const piece = text.trim();
    if (!piece) return;
    const current = draftRef.current.read();
    draftRef.current.write(joinSpeech(current, piece));
  }

  function stop() {
    const current = phaseRef.current;
    if (current === "loading" || current === "transcribing") {
      sessionRef.current += 1;
      localTicketRef.current += 1;
      localBusyRef.current = false;
      recordAbortRef.current?.abort();
      recordAbortRef.current = null;
      becomeIdle();
      setStatus(current === "transcribing" ? "Reconnaissance annulée." : "Écoute annulée.");
      return;
    }
    recordAbortRef.current?.abort();
  }

  function begin(kind: VoiceMode) {
    if (phaseRef.current !== "idle") return;
    if (localBusyRef.current) {
      setStatus("La reconnaissance précédente n’est pas encore terminée.");
      return;
    }
    // L’appel part du clic lui-même. Dans une fonction async, le navigateur refuse le micro.
    const micPromise = beginMic();
    let context: AudioContext;
    try {
      context = beginContext();
    } catch (error) {
      micPromise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
      setStatus(localFailureMessage(error));
      return;
    }
    modeRef.current = kind;
    setMode(kind);
    if (kind === "once") void listenLocal(micPromise, context);
    else void runContinuous(micPromise, context);
  }

  function listen() {
    begin("once");
  }

  function listenContinuous() {
    begin("continuous");
  }

  async function listenLocal(micPromise: Promise<MediaStream>, context: AudioContext) {
    const session = sessionRef.current;
    const controller = new AbortController();
    recordAbortRef.current = controller;
    const guardedMic = micPromise.then(
      (stream) => {
        if (session !== sessionRef.current || controller.signal.aborted) {
          stream.getTracks().forEach((track) => track.stop());
        }
        return stream;
      },
      (error: unknown) => {
        if (session === sessionRef.current) {
          sessionRef.current += 1;
          localTicketRef.current += 1;
          controller.abort();
          localBusyRef.current = false;
          becomeIdle();
          setStatus(localFailureMessage(error));
        }
        throw error;
      },
    );
    void guardedMic.catch(() => {});
    const ticket = localTicketRef.current + 1;
    localTicketRef.current = ticket;
    localBusyRef.current = true;
    movePhase("loading");
    setStatus("Préparation du modèle…");
    try {
      await ensureLocalModel((ratio) => {
        if (session !== sessionRef.current) return;
        if (ratio < 1) setStatus(`Téléchargement du modèle, ${Math.round(ratio * 100)} %.`);
        else setStatus("Démarrage du modèle…");
      });
      if (session !== sessionRef.current || controller.signal.aborted) return;
      setStatus("Ouverture du micro…");
      const stream = await guardedMic;
      if (session !== sessionRef.current || controller.signal.aborted) return;
      movePhase("listening");
      setStatus("Écoute en cours. Arrêter pour transcrire.");
      const captured = await recordPcm(context, stream, controller.signal);
      stream.getTracks().forEach((track) => track.stop());
      recordAbortRef.current = null;
      if (session !== sessionRef.current) return;
      if (!isAudible(captured.samples, captured.sampleRate)) {
        setStatus("Aucun son n’a été capté.");
        return;
      }
      movePhase("transcribing");
      setStatus(captured.limited ? "Limite de 30 secondes. Reconnaissance…" : "Reconnaissance…");
      const text = await transcribeFrench(captured.samples, captured.sampleRate);
      if (session !== sessionRef.current) return;
      if (text) appendHeard(text);
      setStatus(text ? "Texte ajouté." : "Rien n’a été reconnu.");
    } catch (error) {
      if (session !== sessionRef.current) return;
      if (isAbort(error)) {
        setStatus("Écoute annulée.");
        return;
      }
      setStatus(localFailureMessage(error));
    } finally {
      if (localTicketRef.current === ticket) localBusyRef.current = false;
      recordAbortRef.current = null;
      micPromise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
      if (context.state !== "closed") await context.close().catch(() => {});
      if (session === sessionRef.current) becomeIdle();
    }
  }

  async function runContinuous(micPromise: Promise<MediaStream>, context: AudioContext) {
    const session = sessionRef.current;
    const controller = new AbortController();
    recordAbortRef.current = controller;
    const guardedMic = micPromise.then(
      (stream) => {
        if (session !== sessionRef.current || controller.signal.aborted) {
          stream.getTracks().forEach((track) => track.stop());
        }
        return stream;
      },
      (error: unknown) => {
        if (session === sessionRef.current) {
          sessionRef.current += 1;
          localTicketRef.current += 1;
          controller.abort();
          localBusyRef.current = false;
          becomeIdle();
          setStatus(localFailureMessage(error));
        }
        throw error;
      },
    );
    void guardedMic.catch(() => {});
    const ticket = localTicketRef.current + 1;
    localTicketRef.current = ticket;
    localBusyRef.current = true;
    movePhase("loading");
    setStatus("Préparation du modèle…");
    let added = false;
    let sawAudio = false;
    try {
      await ensureLocalModel((ratio) => {
        if (session !== sessionRef.current) return;
        if (ratio < 1) setStatus(`Téléchargement du modèle, ${Math.round(ratio * 100)} %.`);
        else setStatus("Démarrage du modèle…");
      });
      if (session !== sessionRef.current || controller.signal.aborted) return;
      setStatus("Ouverture du micro…");
      const stream = await guardedMic;
      if (session !== sessionRef.current || controller.signal.aborted) return;
      if (context.state === "suspended") await context.resume();
      movePhase("listening");
      setStatus("Écoute continue.");
      const capture = await startPcmCapture(context, stream);
      const segmenter = createPhraseSegmenter(context.sampleRate);
      let chain = Promise.resolve();
      let failed: unknown = null;
      const enqueue = (samples: Float32Array | null) => {
        if (!samples || samples.length === 0) return;
        chain = chain.then(async () => {
          if (failed || session !== sessionRef.current) return;
          if (!isAudible(samples, context.sampleRate)) return;
          sawAudio = true;
          try {
            const text = await transcribeFrench(samples, context.sampleRate);
            if (session !== sessionRef.current) return;
            if (!text) return;
            added = true;
            appendHeard(text);
            setStatus("Texte ajouté.");
          } catch (error) {
            failed = error;
          }
        });
      };
      while (session === sessionRef.current && !failed) {
        await wait(120, controller.signal);
        if (session !== sessionRef.current) break;
        const segment = segmenter.push(capture.take());
        if (segment) enqueue(segment);
        if (controller.signal.aborted || failed) break;
      }
      capture.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const trailing = segmenter.push(capture.take());
      if (trailing) enqueue(trailing);
      enqueue(segmenter.flush());
      stream.getTracks().forEach((track) => track.stop());
      recordAbortRef.current = null;
      if (session !== sessionRef.current) return;
      await chain;
      if (failed) throw failed;
      if (session !== sessionRef.current) return;
      if (!added) setStatus(sawAudio ? "Rien n’a été reconnu." : "Aucun son n’a été capté.");
    } catch (error) {
      if (session !== sessionRef.current) return;
      if (isAbort(error)) {
        setStatus("Écoute annulée.");
        return;
      }
      setStatus(localFailureMessage(error));
    } finally {
      if (localTicketRef.current === ticket) localBusyRef.current = false;
      recordAbortRef.current = null;
      micPromise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
      if (context.state !== "closed") await context.close().catch(() => {});
      if (session === sessionRef.current) becomeIdle();
    }
  }

  return { phase, mode, status, listen, listenContinuous, stop };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

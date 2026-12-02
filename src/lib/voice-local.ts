import type { AutomaticSpeechRecognitionPipeline, ProgressInfo } from "@huggingface/transformers";
// Le paquet n’exporte pas ces fichiers. Le chemin relatif laisse Vite les servir
// depuis la même origine, sans jsDelivr.
import ortMjs from "../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs?url";
import ortWasm from "../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm?url";
import { isAudible, resampleTo16k } from "@/lib/record-pcm";

/** Message quand le navigateur refuse le micro, ou quand la page n’est pas en localhost / https. */
function microphoneDeniedMessage(): string {
  if (typeof window !== "undefined" && window.isSecureContext === false) {
    return "Le micro est bloqué sur cette adresse. Ouvrez http://localhost:8080/.";
  }
  return "Le micro est refusé. Autorisez-le pour ce site : cadenas dans la barre d’adresse, Microphone, puis réessayez.";
}

/** Whisper base, multilingue, quantifié q8. Premier chargement d’environ 81 Mo. */
const MODEL_ID = "onnx-community/whisper-base";

type Transcriber = AutomaticSpeechRecognitionPipeline;

let loading: Promise<Transcriber> | null = null;
const listeners = new Set<(ratio: number) => void>();

function publish(ratio: number) {
  for (const listener of listeners) listener(ratio);
}

/** Le cache du navigateur reste parfois muet. On n’attend pas plus de deux secondes. */
function within<T>(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ done: false }), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve({ done: true, value });
      },
      () => {
        clearTimeout(timer);
        resolve({ done: false });
      },
    );
  });
}

async function browserCacheResponds(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  const opened = await within(caches.open("transformers-cache"), 2000);
  if (!opened.done) return false;
  const matched = await within(opened.value.match("https://huggingface.co/vis-a-vis-cache-probe"), 2000);
  return matched.done;
}

async function loadModel(): Promise<Transcriber> {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  env.useBrowserCache = await browserCacheResponds();
  // GitHub Pages n’envoie pas les en-têtes du wasm multi-fils.
  // Le worker proxy ne répond parfois jamais : l’écran reste alors sur « Préparation du modèle… ».
  if (env.backends.onnx.wasm) {
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
    env.backends.onnx.wasm.wasmPaths = { mjs: ortMjs, wasm: ortWasm };
  }
  let silence: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const model = await new Promise<Transcriber>((resolve, reject) => {
    const arm = () => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Le modèle ne répond pas."));
      }, 45_000);
    };
    const succeed = (value: Transcriber) => {
      if (settled) return;
      settled = true;
      clearTimeout(silence);
      resolve(value);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(silence);
      reject(error);
    };
    arm();
    pipeline("automatic-speech-recognition", MODEL_ID, {
      dtype: "q8",
      device: "wasm",
      progress_callback: (info: ProgressInfo) => {
        if (settled) return;
        if (info.status === "progress" || info.status === "progress_total") {
          arm();
          publish((info.progress ?? 0) / 100);
        }
        if (info.status === "ready") {
          arm();
          publish(1);
        }
      },
    }).then(succeed, fail);
  });
  return model;
}

/** Télécharge et garde le modèle. Les appels suivants réutilisent le même chargement. */
export function ensureLocalModel(onProgress: (ratio: number) => void): Promise<void> {
  listeners.add(onProgress);
  if (!loading) {
    loading = loadModel().catch((error: unknown) => {
      loading = null;
      throw error;
    });
  }
  return loading.then(
    () => {
      listeners.delete(onProgress);
    },
    (error: unknown) => {
      listeners.delete(onProgress);
      throw error;
    },
  );
}

/** Reconnaissance dans l’application. L’audio n’est pas envoyé. Chaîne vide si rien d’audible. */
export async function transcribeFrench(samples: Float32Array, sampleRate: number): Promise<string> {
  if (!isAudible(samples, sampleRate)) return "";
  const transcriber = await loadModelCached();
  const audio = resampleTo16k(samples, sampleRate);
  const output = await transcriber(audio, { language: "french", task: "transcribe" });
  return cleanTranscript(output.text ?? "");
}

/** Whisper renvoie souvent des points ou une indication de silence quand il n’a rien compris. */
function cleanTranscript(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned || /^[\s.….,!?;:'"«»\-–—()]+$/.test(cleaned)) return "";
  if (/^\[(?:blank|silence|musique|music|bruit|applaudissements)[^\]]*\]$/i.test(cleaned)) return "";
  return cleaned;
}

function loadModelCached(): Promise<Transcriber> {
  if (!loading) loading = loadModel().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

export function localFailureMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return microphoneDeniedMessage();
    if (error.name === "NotFoundError") return "Aucun micro.";
  }
  if (error instanceof Error) {
    if (
      error.message.startsWith("Ce navigateur") ||
      error.message.startsWith("Le micro") ||
      error.message.startsWith("Le modèle")
    ) {
      return error.message;
    }
    if (/failed to fetch|network|timeout|http error/i.test(error.message)) {
      return "Le modèle n’a pas pu être téléchargé.";
    }
  }
  return "La reconnaissance dans l’application a échoué.";
}

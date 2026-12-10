type NamedVoice = { name: string; lang: string };

/** Femmes, du français de France vers les autres voix françaises naturelles. */
const FEMALE_FRENCH_NAMES = [
  "google français",
  "google francais",
  "amélie",
  "amelie",
  "audrey",
  "aurélie",
  "aurelie",
  "hortense",
  "julie",
  "denise",
  "virginie",
  "céline",
  "celine",
];

function isFrench(voice: NamedVoice): boolean {
  return voice.lang.toLowerCase().startsWith("fr");
}

function preferredNamed<T extends NamedVoice>(
  voices: readonly T[],
  hints: readonly string[],
): T | undefined {
  const french = voices.filter(isFrench);
  for (const hint of hints) {
    const matches = french.filter((voice) =>
      voice.name.toLowerCase().includes(hint),
    );
    const france = matches.find(
      (voice) => voice.lang.toLowerCase() === "fr-fr",
    );
    if (france) return france;
    if (matches[0]) return matches[0];
  }
  return undefined;
}

/** Préfère une voix de femme. Ne prend pas la première voix fr-FR, souvent Eddy ou Thomas. */
export function preferredFrenchVoice<T extends NamedVoice>(
  voices: readonly T[],
): T | undefined {
  return preferredNamed(voices, FEMALE_FRENCH_NAMES);
}

function rankedFrenchVoices(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice[] {
  const french = voices.filter(isFrench);
  const preferred = preferredFrenchVoice(french);
  if (!preferred) return french;
  return [preferred, ...french.filter((voice) => voice !== preferred)];
}

function voicesReady(synth: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> {
  const current = synth.getVoices();
  if (current.length > 0) return Promise.resolve(current);
  return new Promise((resolve) => {
    const finish = () => {
      synth.removeEventListener("voiceschanged", finish);
      resolve(synth.getVoices());
    };
    synth.addEventListener("voiceschanged", finish);
    window.setTimeout(finish, 600);
  });
}

function speakWithVoice(
  synth: SpeechSynthesis,
  text: string,
  voices: SpeechSynthesisVoice[],
  index: number,
) {
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "fr-FR";
  const voice = voices[index];
  if (voice) {
    try {
      utterance.voice = voice;
    } catch {
      /* fr-FR sur l’énoncé suffit si cette voix est refusée. */
    }
  }
  utterance.onerror = (event) => {
    if (event.error === "interrupted" || event.error === "canceled") return;
    if (index + 1 < voices.length)
      speakWithVoice(synth, text, voices, index + 1);
  };
  synth.resume();
  synth.speak(utterance);
}

/** Lecture en français, voix de femme. `interrupt` coupe la phrase en cours, pour Rejouer. */
export function speakFrench(text: string, interrupt = false) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    throw new Error("Lecture vocale indisponible dans ce navigateur.");
  }
  const synth = window.speechSynthesis;
  const start = () => {
    void voicesReady(synth).then((voices) => {
      speakWithVoice(synth, text, rankedFrenchVoices(voices), 0);
    });
  };
  if (!interrupt) {
    start();
    return;
  }
  synth.cancel();
  window.setTimeout(start, 50);
}

export function stopSpeaking() {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
}

export function speechOutputAvailable(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

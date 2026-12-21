import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ArrowLeftRight, ChevronDown, Moon, Sun } from "lucide-react";
import { FileActions } from "@/components/file-actions";
import {
  BRAILLE_TABLES,
  CHORD_KEYS,
  CODE_TO_DOT,
  DEFAULT_BRAILLE_TABLE_ID,
  type BrailleCatalog,
  type Sign,
} from "@/lib/braille";
import { conversationPdf } from "@/lib/export-pdf";
import {
  downloadBlob,
  type ConversationTurn,
  type FileCell,
} from "@/lib/files";
import {
  BRAILLE_PAGE,
  createHidHost,
  encodeOutput,
  maskFromDots,
  pickBraille,
  readLayout,
  webHid,
  type HidDevice,
  type HidInputReportEvent,
} from "@/lib/hid-braille";
import { useKeyboardVoice } from "@/lib/use-keyboard-voice";
import {
  speakFrench,
  speechOutputAvailable,
  stopSpeaking,
} from "@/lib/voice-browser";

type Side = "left" | "right";
type Theme = "dark" | "light";
type Field = "keyboard" | "braille" | null;

type Cell = {
  ch: string;
  dots: number[] | null;
};

type Message = {
  id: number;
  side: Side;
  text: string;
  cells: Cell[] | null;
  at: Date;
};

/** Ordre d’affichage. Les points viennent de la table choisie. */
const LETTER_ROWS: (string | null)[][] = [
  ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"],
  ["k", "l", "m", "n", "o", "p", "q", "r", "s", "t"],
  ["u", "v", "x", "y", "z", null, null, "w", null, null],
];

const ACCENT_ROWS: (string | null)[][] = [
  [null, null, null, null, null, "ç", "é", "à", "è", "ù"],
  ["â", "ê", "î", "ô", "û", "ë", "ï", "ü", null, null],
  ["ä", null, null, null, "ö", null, null, null, null, "ß"],
  ["Ä", null, null, null, "Ö", "Ç", "É", "Ü", "È", null],
];

const DIGIT_ROWS: (string | null)[][] = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
];

const SIGN_ROWS: (string | null)[][] = [
  [",", ";", ":", ".", "?", "!", "'", '"', "(", ")"],
  ["[", "]", "{", "}", "<", ">", "*", "+", "-", "/"],
  ["=", "%", "&", "@", "#", "$", "€", "\\", "_", "|"],
  ["^", "•", "¦", null, null, null, null, null, null, null],
];

/** Signes luxembourgeois absents de la table d’origine. Gardés en dernier pour les repérer. */
const LUXEMBOURG_ROWS: (string | null)[][] = [["Ë"]];

const PLACED = new Set(
  [LETTER_ROWS, ACCENT_ROWS, DIGIT_ROWS, SIGN_ROWS, LUXEMBOURG_ROWS]
    .flat(2)
    .filter((char): char is string => char !== null),
);

type ChartSection = { label: string; rows: (string | null)[][] };

function extraRows(signs: Sign[]): (string | null)[][] {
  const rows: (string | null)[][] = [];
  for (const entry of signs) {
    const capital =
      entry.char.length === 1 && entry.char >= "A" && entry.char <= "Z";
    if (PLACED.has(entry.char) || capital) continue;
    const row = rows.at(-1);
    if (!row || row.length === 10) rows.push([entry.char]);
    else row.push(entry.char);
  }
  return rows;
}

function chartFor(signs: Sign[]): ChartSection[] {
  const known = new Set(signs.map((sign) => sign.char));
  const sections: ChartSection[] = [
    { label: "Lettres", rows: LETTER_ROWS },
    { label: "Accents", rows: ACCENT_ROWS },
    { label: "Chiffres", rows: DIGIT_ROWS },
    { label: "Signes", rows: SIGN_ROWS },
    { label: "Luxembourg", rows: LUXEMBOURG_ROWS },
  ];
  const visible = sections.filter((section) =>
    section.rows.some((row) =>
      row.some((char) => char !== null && known.has(char)),
    ),
  );
  const extras = extraRows(signs);
  if (extras.length > 0) visible.push({ label: "Autres", rows: extras });
  return visible;
}

function tableChoiceLabel(table: BrailleCatalog): string {
  const twins = BRAILLE_TABLES.filter(
    (entry) => entry.name === table.name,
  ).length;
  return twins > 1 ? `${table.name} (${table.id})` : table.name;
}

type EncodeMode =
  "release" | "press" | "toggle-release" | "toggle-button" | "simulator";

const ENCODE_MODES: { id: EncodeMode; label: string }[] = [
  { id: "release", label: "Encodage quand on relâche les touches" },
  { id: "press", label: "Encodage quand on appuie les touches" },
  {
    id: "toggle-release",
    label: "Interrupteurs, encodage au dernier relâchement",
  },
  { id: "toggle-button", label: "Interrupteurs, encodage au bouton" },
  { id: "simulator", label: "Simulateur" },
];

const IDLE_HINT: Record<EncodeMode, string> = {
  release: "Maintenez, puis relâchez.",
  press: "L’accord s’écrit à l’appui.",
  "toggle-release": "Relâchez la dernière touche.",
  "toggle-button": "Puis le bouton Encoder.",
  simulator: "En attente de la plage.",
};

const PRESS_TEMPOS: { ms: number; label: string }[] = [
  { ms: 0, label: "Immédiat" },
  { ms: 100, label: "1/10 s" },
  { ms: 500, label: "1/2 s" },
  { ms: 1000, label: "1 s" },
];

/** Mode relâchement : écart fixe entre deux touches d’un même geste. Ni réglable, ni affiché. */
const RELEASE_GRACE_MS = 100;
const FRAME_MIN = 480;
const FRAME_DEFAULT = 1040;

function clampFrameWidth(value: number) {
  if (typeof window === "undefined") return value;
  const max = window.innerWidth;
  const min = Math.min(FRAME_MIN, max);
  return Math.round(Math.min(max, Math.max(min, value)));
}

function trimCells(cells: Cell[]): Cell[] {
  let start = 0;
  let end = cells.length;
  while (start < end && cells[start].ch.trim() === "") start += 1;
  while (end > start && cells[end - 1].ch.trim() === "") end -= 1;
  return cells.slice(start, end);
}

/** Même découpage que l’envoi clavier : espace, tabulation et saut de ligne sont une cellule vide. */
function fileCellsFromText(
  text: string,
  dotsForChar: (char: string) => number[] | null,
): FileCell[] {
  const added: FileCell[] = [];
  for (const ch of text) {
    if (ch === "\r") continue;
    if (ch === "\n" || ch === "\t" || ch === " ") {
      added.push({ ch: " ", dots: null });
      continue;
    }
    added.push({ ch, dots: dotsForChar(ch) });
  }
  return added;
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function DotGrid({
  dots,
  large = false,
  compact = false,
}: {
  dots: number[] | null;
  large?: boolean;
  compact?: boolean;
}) {
  const on = new Set(dots ?? []);
  return (
    <span
      className={
        large
          ? "grid grid-cols-2 gap-1"
          : compact
            ? "grid grid-cols-2 gap-px"
            : "grid grid-cols-2 gap-0.5"
      }
      aria-hidden="true"
    >
      {[1, 4, 2, 5, 3, 6, 7, 8].map((dot) => (
        <span
          key={dot}
          className={
            (large ? "size-2 " : compact ? "size-1.5 " : "size-2 ") +
            "rounded-full border " +
            (on.has(dot)
              ? "border-accent bg-accent"
              : "border-dot bg-transparent")
          }
        />
      ))}
    </span>
  );
}

function ChordCell({ dots, char }: { dots: number[]; char: string }) {
  const on = new Set(dots);
  return (
    <span
      data-testid="chord-preview"
      className="chord-cell"
      data-dots={dots.join("-")}
      aria-hidden="true"
    >
      <span className="chord-cell-grid">
        {[1, 4, 2, 5, 3, 6, 7, 8].map((dot) => (
          <span
            key={dot}
            data-dot={dot}
            className={on.has(dot) ? "chord-pip on" : "chord-pip"}
          />
        ))}
      </span>
      <span className="chord-cell-label">{char}</span>
    </span>
  );
}

function Glyph({ cell }: { cell: Cell }) {
  if (cell.ch === " ") {
    return (
      <span
        className="inline-block w-3"
        data-char=" "
        data-dots=""
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className="inline-flex w-7 flex-col items-center gap-1"
      data-char={cell.ch}
      data-dots={cell.dots?.join("-") ?? ""}
      aria-hidden="true"
    >
      <DotGrid dots={cell.dots} />
      <span className="font-serif text-base leading-none">{cell.ch}</span>
    </span>
  );
}

const QWERTY_LEGEND: Record<string, string> = Object.fromEntries(
  CHORD_KEYS.map((key) => [key.code, key.qwerty]),
);

type LayoutMap = { get(code: string): string | undefined };
type LayoutKeyboard = {
  getLayoutMap(): Promise<LayoutMap>;
  addEventListener?(type: "layoutchange", listener: () => void): void;
  removeEventListener?(type: "layoutchange", listener: () => void): void;
};

function layoutKeyboard(): LayoutKeyboard | null {
  const keyboard = (
    navigator as Navigator & { keyboard?: Partial<LayoutKeyboard> }
  ).keyboard;
  if (!keyboard || typeof keyboard.getLayoutMap !== "function") return null;
  return keyboard as LayoutKeyboard;
}

function shownKey(raw: string | undefined, fallback: string): string {
  if (!raw || raw === "Dead" || [...raw].length !== 1) return fallback;
  return raw >= "a" && raw <= "z" ? raw.toUpperCase() : raw;
}

function chordKeyLine(legend: Record<string, string>): string {
  const labels = CHORD_KEYS.map((key) => legend[key.code] ?? key.qwerty);
  const name =
    legend.KeyA === "Q" && legend.Semicolon === "M"
      ? "AZERTY"
      : legend.KeyA === "A" && legend.Semicolon === ";"
        ? "QWERTY"
        : "";
  const row = `${labels.slice(0, 4).join(" ")} et ${labels.slice(4).join(" ")}`;
  return `${name ? `${name} : ` : ""}${row} sont les points 7 3 2 1 4 5 6 8.`;
}

function DocButton({
  label,
  title,
  headingId,
  children,
}: {
  label: string;
  title: string;
  headingId: string;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        title={title}
        onClick={() => {
          const dialog = dialogRef.current;
          if (dialog && !dialog.open) dialog.showModal();
        }}
        className="btn h-8 rounded-full px-3 text-sm"
      >
        {label}
      </button>
      <dialog
        ref={dialogRef}
        className="help-dialog"
        aria-labelledby={headingId}
        onClick={(event) => {
          if (event.target === dialogRef.current) dialogRef.current?.close();
        }}
      >
        <div className="p-5">
          {children}
          <form method="dialog" className="mt-5">
            <button
              type="submit"
              title="Fermer cette fenêtre."
              className="btn h-11 rounded-lg px-4 text-sm font-semibold"
            >
              Fermer
            </button>
          </form>
        </div>
      </dialog>
    </>
  );
}

export function VisAVis() {
  const [theme, setTheme] = useState<Theme>("dark");
  const [active, setActive] = useState<Field>(null);
  const [lastField, setLastField] = useState<"keyboard" | "braille">(
    "keyboard",
  );
  const [draft, setDraft] = useState("");
  const [plageLink, setPlageLink] = useState<"attente" | "ok" | "absente">(
    "attente",
  );
  const [cells, setCells] = useState<Cell[]>([]);
  const [cursor, setCursor] = useState(0);
  const [previewDots, setPreviewDots] = useState<number[]>([]);
  const [unknown, setUnknown] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [live, setLive] = useState("");
  const [mode, setMode] = useState<EncodeMode>("release");
  const [tempo, setTempo] = useState(0);
  const [toggleDots, setToggleDots] = useState<number[]>([]);
  const [frameWidth, setFrameWidth] = useState(FRAME_DEFAULT);
  const [hearBraille, setHearBraille] = useState(false);
  const [hearKeyboard, setHearKeyboard] = useState(false);
  const [tableId, setTableId] = useState(DEFAULT_BRAILLE_TABLE_ID);
  const table =
    BRAILLE_TABLES.find((entry) => entry.id === tableId) ?? BRAILLE_TABLES[0];
  const tableRef = useRef(table);
  tableRef.current = table;
  const [insecureContext, setInsecureContext] = useState(false);
  const [speechNote, setSpeechNote] = useState("");
  const [keyLegend, setKeyLegend] = useState(QWERTY_LEGEND);

  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const brailleRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLSpanElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(false);
  const lastFieldRef = useRef<"keyboard" | "braille">("keyboard");
  const holdFocusRef = useRef(() => {});
  const cellsRef = useRef<Cell[]>([]);
  const cursorRef = useRef(0);
  const draftRef = useRef("");
  const heldRef = useRef(new Set<string>());
  const chordRef = useRef(new Set<number>());
  const togglesRef = useRef(new Set<number>());
  const gestureRef = useRef<{ index: number; inserted: boolean } | null>(null);
  const modeRef = useRef<EncodeMode>("release");
  const modeTouchedRef = useRef(false);
  const modeBeforeSimulatorRef = useRef<EncodeMode>("release");
  const leaveSimulatorRef = useRef(() => {});
  const tempoRef = useRef(0);
  const sourceDotRef = useRef(new Map<string, number>());
  const graceRef = useRef(new Map<number, number>());
  const pressTimerRef = useRef<number | null>(null);
  const releaseTimerRef = useRef<number | null>(null);
  const pressCommittedRef = useRef(false);
  const idRef = useRef(1);
  const unknownTimer = useRef<number | null>(null);
  const hearBrailleRef = useRef(false);
  const hearKeyboardRef = useRef(false);
  const deviceRef = useRef<HidDevice | null>(null);
  const displayRef = useRef<{ shown: Cell[]; offset: number; locked: boolean }>(
    {
      shown: [],
      offset: 0,
      locked: false,
    },
  );
  const sendChainRef = useRef(Promise.resolve());
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const linkLogRef = useRef<boolean | null>(null);
  const gesturesRef = useRef({
    chord(_dots: number[]) {},
    space() {},
    backspace() {},
    home() {},
    end() {},
    pan(_direction: -1 | 1) {},
    route(_cell: number) {},
    fn(_key: number) {},
    resize() {},
    syncFromField() {},
  });

  useEffect(() => {
    setInsecureContext(window.isSecureContext === false);
  }, []);

  useEffect(() => {
    const keyboard = layoutKeyboard();
    if (!keyboard) return;
    let cancel = false;
    const read = () => {
      keyboard
        .getLayoutMap()
        .then((map) => {
          if (cancel) return;
          const next: Record<string, string> = {};
          for (const key of CHORD_KEYS) {
            next[key.code] = shownKey(map.get(key.code), key.qwerty);
          }
          setKeyLegend(next);
        })
        .catch(() => {});
    };
    read();
    const listen = typeof keyboard.addEventListener === "function";
    if (listen) keyboard.addEventListener?.("layoutchange", read);
    else window.addEventListener("focus", read);
    return () => {
      cancel = true;
      if (listen) keyboard.removeEventListener?.("layoutchange", read);
      else window.removeEventListener("focus", read);
    };
  }, []);

  const voice = useKeyboardVoice({
    read: () => draftRef.current,
    write: (value) => {
      draftRef.current = value;
      setDraft(value);
    },
  });

  function windowMasks(list: Cell[], offset: number, count: number): number[] {
    const masks: number[] = [];
    for (let index = 0; index < count; index += 1)
      masks.push(maskFromDots(list[offset + index]?.dots));
    return masks;
  }

  function revealOffset(
    offset: number,
    caret: number,
    length: number,
    count: number,
  ): number {
    const size = Math.max(1, count);
    const max = Math.max(0, length - size);
    let next = Math.max(0, Math.min(offset, max));
    if (caret < next || caret >= next + size) {
      const anchor = Math.min(Math.max(caret, 0), Math.max(0, length - 1));
      next = Math.min(max, Math.floor(anchor / size) * size);
    }
    return next;
  }

  function flushDisplay() {
    const device = deviceRef.current;
    if (!device) return;
    const layout = readLayout(device);
    if (!layout || layout.cellCount <= 0) return;
    const display = displayRef.current;
    const max = Math.max(0, display.shown.length - layout.cellCount);
    display.offset = Math.max(0, Math.min(display.offset, max));
    const bytes = encodeOutput(
      layout,
      windowMasks(display.shown, display.offset, layout.cellCount),
    );
    const reportId = layout.outputReportId;
    sendChainRef.current = sendChainRef.current
      .catch(() => undefined)
      .then(async () => {
        if (deviceRef.current !== device) return;
        try {
          if (!device.opened) await device.open();
          await device.sendReport(reportId, bytes);
        } catch {
          console.warn("[plage] envoi impossible");
        }
      });
  }

  /** La plage ne reçoit que la fenêtre. Le verrou du clavier reste ici : HID n’a pas de source. */
  function publishPlage(list: Cell[], caret: number, source = "vis-a-vis") {
    const display = displayRef.current;
    if (source === "clavier") {
      display.locked = true;
      display.shown = list;
      display.offset = 0;
      flushDisplay();
      return;
    }
    if (display.locked) return;
    const count = deviceRef.current
      ? (readLayout(deviceRef.current)?.cellCount ?? 20)
      : 20;
    display.shown = list;
    display.offset = revealOffset(display.offset, caret, list.length, count);
    flushDisplay();
  }

  function commit(next: Cell[], nextCursor: number, publish = true) {
    cellsRef.current = next;
    cursorRef.current = nextCursor;
    setCells(next);
    setCursor(nextCursor);
    // Un envoi venu de Plage ne republie pas : la ligne braille resterait alors changée.
    if (publish) publishPlage(next, nextCursor);
  }

  function updateDraft(value: string) {
    draftRef.current = value;
    setDraft(value);
  }

  function insertCells(added: Cell[], publish = true) {
    if (added.length === 0) return;
    const current = cellsRef.current;
    const index = cursorRef.current;
    commit(
      [...current.slice(0, index), ...added, ...current.slice(index)],
      index + added.length,
      publish,
    );
  }

  function insertFromChart(char: string) {
    const dots = tableRef.current.dotsForChar(char);
    if (!dots || dots.length === 0) return;
    insertCells([{ ch: char, dots }]);
  }

  function backspace(publish = true) {
    const index = cursorRef.current;
    if (index === 0) return;
    const current = cellsRef.current;
    commit(
      [...current.slice(0, index - 1), ...current.slice(index)],
      index - 1,
      publish,
    );
  }

  function delForward() {
    const index = cursorRef.current;
    const current = cellsRef.current;
    if (index >= current.length) return;
    commit([...current.slice(0, index), ...current.slice(index + 1)], index);
  }

  function move(delta: number) {
    const next = Math.max(
      0,
      Math.min(cellsRef.current.length, cursorRef.current + delta),
    );
    commit(cellsRef.current, next);
  }

  function pushMessage(side: Side, text: string, braille: Cell[] | null) {
    const id = idRef.current;
    idRef.current += 1;
    setMessages((prev) => [
      ...prev,
      { id, side, text, cells: braille, at: new Date() },
    ]);
    setLive(
      side === "left"
        ? `Message clavier envoyé. ${text}`
        : `Message braille envoyé. ${text}`,
    );
    const aloud =
      (side === "right" && hearBrailleRef.current) ||
      (side === "left" && hearKeyboardRef.current);
    if (!aloud) return;
    try {
      speakFrench(text);
    } catch (error) {
      setSpeechNote(
        error instanceof Error ? error.message : "Lecture vocale indisponible.",
      );
    }
  }

  function toggleSpeech(which: Side) {
    if (!speechOutputAvailable()) {
      setSpeechNote("Lecture vocale indisponible dans ce navigateur.");
      return;
    }
    const enabled =
      which === "left" ? !hearBrailleRef.current : !hearKeyboardRef.current;
    if (which === "left") {
      hearBrailleRef.current = enabled;
      setHearBraille(enabled);
    } else {
      hearKeyboardRef.current = enabled;
      setHearKeyboard(enabled);
    }
    setSpeechNote("");
    if (!enabled) stopSpeaking();
  }

  function replayLast(source: Side) {
    const text = [...messages]
      .reverse()
      .find((message) => message.side === source)?.text;
    if (!text) return;
    if (!speechOutputAvailable()) {
      setSpeechNote("Lecture vocale indisponible dans ce navigateur.");
      return;
    }
    try {
      speakFrench(text, true);
      setSpeechNote("");
    } catch (error) {
      setSpeechNote(
        error instanceof Error ? error.message : "Lecture vocale indisponible.",
      );
    }
  }

  /** Texte → accords de la table choisie. Espace, tabulation et saut de ligne sont une cellule vide. */
  function cellsFromText(text: string): Cell[] {
    const added: Cell[] = [];
    for (const ch of text) {
      if (ch === "\r") continue;
      if (ch === "\n" || ch === "\t" || ch === " ") {
        added.push({ ch: " ", dots: null });
        continue;
      }
      added.push({ ch, dots: tableRef.current.dotsForChar(ch) });
    }
    return added;
  }

  function sendKeyboard() {
    const text = draftRef.current.trim();
    if (!text) return;
    const chord = cellsFromText(text);
    pushMessage("left", text, null);
    publishPlage(chord, chord.length, "clavier");
    updateDraft("");
  }

  function sendBraille() {
    const trimmed = trimCells(cellsRef.current);
    if (trimmed.length === 0) return;
    pushMessage("right", trimmed.map((cell) => cell.ch).join(""), trimmed);
    commit([], 0);
  }

  function flashUnknown() {
    setUnknown(true);
    setLive("Accord inconnu.");
    if (unknownTimer.current) window.clearTimeout(unknownTimer.current);
    unknownTimer.current = window.setTimeout(() => setUnknown(false), 900);
  }

  function insertReceivedChord(raw: number[], publish = true) {
    const dots = [...new Set(raw)]
      .filter((dot) => Number.isInteger(dot) && dot >= 1 && dot <= 8)
      .sort((a, b) => a - b);
    if (dots.length === 0) return;
    const hit = tableRef.current.resolveChord(dots);
    if (!hit) {
      flashUnknown();
      return;
    }
    setUnknown(false);
    insertCells([{ ch: hit.char, dots: hit.dots }], publish);
  }

  function insertText(text: string) {
    insertCells(cellsFromText(text));
  }

  const apiRef = useRef({
    setPreview: setPreviewDots,
    insertChord(hit: { char: string; dots: number[] }) {
      setUnknown(false);
      insertCells([{ ch: hit.char, dots: hit.dots }]);
    },
    insertRaw(raw: number[], publish = true) {
      insertReceivedChord(raw, publish);
    },
    insertSpace(publish = true) {
      insertCells([{ ch: " ", dots: null }], publish);
    },
    insertText,
    backspace,
    delForward,
    move,
    sendBraille,
    flashUnknown,
  });

  apiRef.current = {
    setPreview: setPreviewDots,
    insertChord(hit) {
      setUnknown(false);
      insertCells([{ ch: hit.char, dots: hit.dots }]);
    },
    insertRaw(raw: number[], publish = true) {
      insertReceivedChord(raw, publish);
    },
    insertSpace(publish = true) {
      insertCells([{ ch: " ", dots: null }], publish);
    },
    insertText,
    backspace,
    delForward,
    move,
    sendBraille,
    flashUnknown,
  };

  function sortedDots(source: Set<number>): number[] {
    return [...source].sort((a, b) => a - b);
  }

  function clearPressTimer() {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  }

  function clearReleaseTimer() {
    if (releaseTimerRef.current !== null) {
      window.clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }

  /** Les touches relâchées à moins d’un dixième de seconde l’une de l’autre restent dans l’accord. */
  function flushStaleRelease(now: number) {
    let latest = 0;
    for (const at of graceRef.current.values()) latest = Math.max(latest, at);
    if (latest === 0 || now - latest <= RELEASE_GRACE_MS) return;
    for (const dot of graceRef.current.keys()) chordRef.current.delete(dot);
    graceRef.current.clear();
    clearReleaseTimer();
  }

  function chordAfterGroupedRelease(now: number): number[] {
    flushStaleRelease(now);
    return sortedDots(chordRef.current);
  }

  function scheduleReleaseGrace() {
    clearReleaseTimer();
    if (graceRef.current.size === 0) return;
    releaseTimerRef.current = window.setTimeout(() => {
      releaseTimerRef.current = null;
      if (modeRef.current !== "release") return;
      for (const dot of graceRef.current.keys()) {
        if (!dotStillHeld(dot)) chordRef.current.delete(dot);
      }
      graceRef.current.clear();
      if (chordStillHeld()) paint(sortedDots(chordRef.current));
    }, RELEASE_GRACE_MS);
  }

  function notePartialRelease(dot: number) {
    const now = Date.now();
    flushStaleRelease(now);
    graceRef.current.set(dot, now);
    scheduleReleaseGrace();
  }

  function publishToggles() {
    const dots = sortedDots(togglesRef.current);
    setToggleDots(dots);
    return dots;
  }

  function paint(dots: number[]) {
    if (modeRef.current !== "toggle-button") {
      setPreviewDots(dots);
      return;
    }
    const merged = new Set<number>([...togglesRef.current, ...dots]);
    setPreviewDots([...merged].sort((a, b) => a - b));
  }

  function commitChord(dots: number[]) {
    const hit = tableRef.current.resolveChord(dots);
    if (hit) {
      setUnknown(false);
      insertCells([{ ch: hit.char, dots: hit.dots }]);
      return;
    }
    if (dots.length > 0) flashUnknown();
  }

  function chordStillHeld(): boolean {
    for (const id of heldRef.current) {
      if (modeRef.current === "toggle-button" && id.startsWith("ptr-"))
        continue;
      return true;
    }
    return false;
  }

  function dotStillHeld(dot: number): boolean {
    for (const [id, value] of sourceDotRef.current) {
      if (value === dot && heldRef.current.has(id)) return true;
    }
    return false;
  }

  function armPress() {
    if (tempoRef.current === 0) {
      applyProvisional(
        tableRef.current.resolveChord(sortedDots(chordRef.current)),
      );
      return;
    }
    clearPressTimer();
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = null;
      if (modeRef.current !== "press" || pressCommittedRef.current) return;
      pressCommittedRef.current = true;
      gestureRef.current = null;
      commitChord(sortedDots(chordRef.current));
    }, tempoRef.current);
  }

  function applyProvisional(hit: { char: string; dots: number[] } | null) {
    const gesture = gestureRef.current;
    if (!gesture) {
      if (hit) {
        const index = cursorRef.current;
        insertCells([{ ch: hit.char, dots: hit.dots }]);
        gestureRef.current = { index, inserted: true };
      } else {
        gestureRef.current = { index: cursorRef.current, inserted: false };
      }
      return;
    }
    if (gesture.inserted && hit) {
      const next = cellsRef.current.slice();
      next[gesture.index] = { ch: hit.char, dots: hit.dots };
      commit(next, gesture.index + 1);
    } else if (gesture.inserted && !hit) {
      commit(
        [
          ...cellsRef.current.slice(0, gesture.index),
          ...cellsRef.current.slice(gesture.index + 1),
        ],
        gesture.index,
      );
      gesture.inserted = false;
    } else if (!gesture.inserted && hit) {
      const index = gesture.index;
      const current = cellsRef.current;
      commit(
        [
          ...current.slice(0, index),
          { ch: hit.char, dots: hit.dots },
          ...current.slice(index),
        ],
        index + 1,
      );
      gesture.inserted = true;
    }
  }

  function pressSource(id: string, dot: number) {
    if (modeRef.current === "simulator") return;
    if (heldRef.current.has(id)) return;
    heldRef.current.add(id);
    sourceDotRef.current.set(id, dot);
    const current = modeRef.current;

    if (current === "toggle-button") {
      if (togglesRef.current.has(dot)) togglesRef.current.delete(dot);
      else togglesRef.current.add(dot);
      publishToggles();
      paint([]);
      return;
    }

    if (current === "toggle-release") {
      if (togglesRef.current.has(dot)) togglesRef.current.delete(dot);
      else togglesRef.current.add(dot);
      setPreviewDots(sortedDots(togglesRef.current));
      return;
    }

    if (
      current === "press" &&
      tempoRef.current > 0 &&
      pressCommittedRef.current
    )
      return;

    graceRef.current.delete(dot);
    chordRef.current.add(dot);
    paint(sortedDots(chordRef.current));
    if (current === "release") scheduleReleaseGrace();
    if (current === "press") armPress();
  }

  function releaseSource(id: string) {
    if (modeRef.current === "simulator") return;
    if (!heldRef.current.has(id)) return;
    const dot = sourceDotRef.current.get(id);
    heldRef.current.delete(id);
    sourceDotRef.current.delete(id);
    const current = modeRef.current;

    if (current === "toggle-button") {
      paint([]);
      return;
    }

    if (current === "toggle-release") {
      if (chordStillHeld()) {
        setPreviewDots(sortedDots(togglesRef.current));
        return;
      }
      const dots = sortedDots(togglesRef.current);
      togglesRef.current.clear();
      setPreviewDots([]);
      commitChord(dots);
      return;
    }

    if (current === "press") {
      if (chordStillHeld()) {
        paint(sortedDots(chordRef.current));
        return;
      }
      clearPressTimer();
      const dots = sortedDots(chordRef.current);
      const committed = pressCommittedRef.current;
      const gesture = gestureRef.current;
      pressCommittedRef.current = false;
      gestureRef.current = null;
      chordRef.current.clear();
      graceRef.current.clear();
      setPreviewDots([]);
      if (tempoRef.current === 0) {
        if (gesture && !gesture.inserted && dots.length > 0) flashUnknown();
      } else if (!committed) commitChord(dots);
      return;
    }

    if (chordStillHeld()) {
      if (dot !== undefined && !dotStillHeld(dot)) notePartialRelease(dot);
      paint(sortedDots(chordRef.current));
      return;
    }

    clearReleaseTimer();
    const list = chordAfterGroupedRelease(Date.now());
    chordRef.current.clear();
    graceRef.current.clear();
    setPreviewDots([]);
    commitChord(list);
  }

  function encodeToggles() {
    const dots = sortedDots(togglesRef.current);
    if (dots.length === 0) return;
    const hit = tableRef.current.resolveChord(dots);
    if (!hit) {
      flashUnknown();
      return;
    }
    togglesRef.current.clear();
    publishToggles();
    paint([]);
    setUnknown(false);
    insertCells([{ ch: hit.char, dots: hit.dots }]);
  }

  function cancelGesture() {
    clearPressTimer();
    clearReleaseTimer();
    heldRef.current.clear();
    sourceDotRef.current.clear();
    graceRef.current.clear();
    gestureRef.current = null;
    pressCommittedRef.current = false;
    chordRef.current.clear();
    if (modeRef.current === "toggle-button") {
      paint([]);
      return;
    }
    togglesRef.current.clear();
    setToggleDots([]);
    setPreviewDots([]);
  }

  function changeMode(next: EncodeMode) {
    if (next === "simulator" && modeRef.current !== "simulator") {
      modeBeforeSimulatorRef.current = modeRef.current;
    }
    modeTouchedRef.current = true;
    modeRef.current = next;
    setMode(next);
    if (next === "simulator") {
      remember("keyboard");
      setActive("keyboard");
      keyboardRef.current?.focus();
    }
    cancelGesture();
    togglesRef.current.clear();
    setToggleDots([]);
    setPreviewDots([]);
    setUnknown(false);
  }

  function changeTempo(ms: number) {
    tempoRef.current = ms;
    setTempo(ms);
  }

  const handlersRef = useRef({
    onKeyDown(_event: KeyboardEvent) {},
    onKeyUp(_event: KeyboardEvent) {},
    cancel() {},
  });
  function brailleFocused() {
    const node = brailleRef.current;
    return !!node && node.contains(document.activeElement);
  }

  handlersRef.current = {
    onKeyDown(event: KeyboardEvent) {
      if (!brailleFocused()) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const dot = CODE_TO_DOT[event.code];
      if (dot) {
        event.preventDefault();
        if (modeRef.current === "simulator") return;
        if (event.repeat || heldRef.current.has(event.code)) return;
        pressSource(event.code, dot);
        return;
      }
      const chording = heldRef.current.size > 0;
      if (event.code === "Enter") {
        event.preventDefault();
        if (!chording) sendBraille();
        return;
      }
      if (event.code === "Space") {
        event.preventDefault();
        if (!chording) insertCells([{ ch: " ", dots: null }]);
        return;
      }
      if (event.code === "Backspace") {
        event.preventDefault();
        if (!chording) backspace();
        return;
      }
      if (event.code === "Delete") {
        event.preventDefault();
        if (!chording) delForward();
        return;
      }
      if (event.code === "ArrowLeft" || event.code === "Home") {
        event.preventDefault();
        if (!chording) move(event.code === "Home" ? -1e9 : -1);
        return;
      }
      if (event.code === "ArrowRight" || event.code === "End") {
        event.preventDefault();
        if (!chording) move(event.code === "End" ? 1e9 : 1);
      }
    },
    onKeyUp(event: KeyboardEvent) {
      if (!CODE_TO_DOT[event.code]) return;
      if (modeRef.current === "simulator") {
        event.preventDefault();
        return;
      }
      if (!heldRef.current.has(event.code)) return;
      event.preventDefault();
      releaseSource(event.code);
    },
    cancel() {
      cancelGesture();
    },
  };

  function markSimulatorWrite() {
    cancelGesture();
    remember("keyboard");
    setActive("keyboard");
  }

  gesturesRef.current = {
    chord(dots) {
      if (modeRef.current !== "simulator" || dots.length === 0) return;
      apiRef.current.insertRaw(dots, false);
      markSimulatorWrite();
    },
    space() {
      if (modeRef.current !== "simulator") return;
      apiRef.current.insertSpace(false);
      markSimulatorWrite();
    },
    backspace() {
      if (modeRef.current !== "simulator") return;
      apiRef.current.backspace(false);
      markSimulatorWrite();
    },
    home() {
      displayRef.current.offset = 0;
      flushDisplay();
      if (modeRef.current !== "simulator") return;
      commit(cellsRef.current, 0, false);
      markSimulatorWrite();
    },
    end() {
      const count = deviceRef.current
        ? (readLayout(deviceRef.current)?.cellCount ?? 20)
        : 20;
      const shown = displayRef.current.shown;
      displayRef.current.offset = Math.max(0, shown.length - count);
      flushDisplay();
      if (modeRef.current !== "simulator") return;
      commit(cellsRef.current, cellsRef.current.length, false);
      markSimulatorWrite();
    },
    pan(direction) {
      const count = deviceRef.current
        ? (readLayout(deviceRef.current)?.cellCount ?? 20)
        : 20;
      const display = displayRef.current;
      const max = Math.max(0, display.shown.length - count);
      display.offset = Math.max(
        0,
        Math.min(max, display.offset + direction * count),
      );
      flushDisplay();
    },
    route(cell) {
      if (modeRef.current !== "simulator") return;
      const index = displayRef.current.offset + cell;
      commit(
        cellsRef.current,
        Math.max(0, Math.min(index, cellsRef.current.length)),
        false,
      );
      markSimulatorWrite();
    },
    fn(key) {
      if (key === 1) apiRef.current.sendBraille();
    },
    resize() {
      flushDisplay();
    },
    syncFromField() {
      if (displayRef.current.locked) flushDisplay();
      else publishPlage(cellsRef.current, cursorRef.current);
    },
  };

  leaveSimulatorRef.current = () => {
    if (modeRef.current !== "simulator") return;
    const back = modeBeforeSimulatorRef.current;
    const narrow = window.matchMedia("(max-width: 767px)").matches;
    const touch = window.matchMedia(
      "(pointer: coarse) and (max-width: 1024px)",
    ).matches;
    const fallback: EncodeMode = narrow || touch ? "toggle-button" : "release";
    changeMode(back !== "simulator" ? back : fallback);
  };

  async function requestPlage() {
    const hid = webHid();
    if (!hid?.requestDevice) {
      console.warn("[plage] WebHID indisponible.");
      return;
    }
    try {
      await hid.requestDevice({ filters: [{ usagePage: BRAILLE_PAGE }] });
    } catch {
      console.warn("[plage] choix annulé");
    }
    await refreshRef.current();
  }

  useEffect(() => {
    const session = createHidHost({
      chord(dots) {
        gesturesRef.current.chord(dots);
      },
      space() {
        gesturesRef.current.space();
      },
      backspace() {
        gesturesRef.current.backspace();
      },
      home() {
        gesturesRef.current.home();
      },
      end() {
        gesturesRef.current.end();
      },
      pan(direction) {
        gesturesRef.current.pan(direction);
      },
      route(cell) {
        gesturesRef.current.route(cell);
      },
      fn(key) {
        gesturesRef.current.fn(key);
      },
      resize() {
        gesturesRef.current.resize();
      },
    });

    let listener: EventListener | null = null;
    let boundHid: ReturnType<typeof webHid> = null;
    let onConnect: EventListener | null = null;
    let onDisconnect: EventListener | null = null;
    let alive = true;

    function detach() {
      const device = deviceRef.current;
      if (device && listener)
        device.removeEventListener("inputreport", listener);
      listener = null;
      deviceRef.current = null;
      session.reset();
    }

    function onReport(event: Event) {
      const report = event as HidInputReportEvent;
      report.preventDefault();
      const device = deviceRef.current;
      if (!device) return;
      session.report(device, report.reportId, report.data);
    }

    async function attach(device: HidDevice) {
      if (deviceRef.current === device) {
        const before = session.cellCount;
        const count = session.sync(device);
        if (count > 0 && count !== before) gesturesRef.current.resize();
        return;
      }
      detach();
      listener = onReport;
      device.addEventListener("inputreport", listener);
      deviceRef.current = device;
      try {
        if (!device.opened) await device.open();
      } catch {
        console.warn("[plage] ouverture impossible");
        detach();
        return;
      }
      if (!alive || deviceRef.current !== device) return;
      session.sync(device);
      gesturesRef.current.syncFromField();
    }

    async function refresh() {
      const hid = webHid();
      if (!hid?.getDevices) {
        detach();
        setPlageLink("absente");
        leaveSimulatorRef.current();
        if (linkLogRef.current !== false)
          console.warn("[plage] aucune plage braille.");
        linkLogRef.current = false;
        return;
      }
      let devices: HidDevice[] = [];
      try {
        devices = await hid.getDevices();
      } catch {
        devices = [];
      }
      if (!alive) return;
      const device = pickBraille(devices);
      if (!device) {
        detach();
        setPlageLink("absente");
        leaveSimulatorRef.current();
        if (linkLogRef.current !== false)
          console.warn("[plage] aucune plage braille.");
        linkLogRef.current = false;
        return;
      }
      setPlageLink("ok");
      if (linkLogRef.current !== true) console.log("[plage] connectée");
      linkLogRef.current = true;
      await attach(device);
    }

    function bind() {
      const hid = webHid();
      if (hid === boundHid && onConnect) return;
      if (boundHid && onConnect && onDisconnect) {
        boundHid.removeEventListener("connect", onConnect);
        boundHid.removeEventListener("disconnect", onDisconnect);
      }
      boundHid = hid;
      if (!hid) {
        onConnect = null;
        onDisconnect = null;
        return;
      }
      onConnect = () => {
        void refresh();
      };
      onDisconnect = () => {
        void refresh();
      };
      hid.addEventListener("connect", onConnect);
      hid.addEventListener("disconnect", onDisconnect);
    }

    refreshRef.current = refresh;
    function tick() {
      bind();
      void refresh();
    }
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
      if (boundHid && onConnect && onDisconnect) {
        boundHid.removeEventListener("connect", onConnect);
        boundHid.removeEventListener("disconnect", onDisconnect);
      }
      detach();
      refreshRef.current = async () => {};
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const onResize = () => setFrameWidth((current) => clampFrameWidth(current));
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  function startResize(
    side: "left" | "right",
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    event.preventDefault();
    const pointerId = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(pointerId);
    } catch {
      /* pointeur synthétique */
    }
    const startX = event.clientX;
    const startWidth =
      frameRef.current?.getBoundingClientRect().width ?? frameWidth;
    const move = (pointerEvent: PointerEvent) => {
      if (pointerEvent.pointerId !== pointerId) return;
      const delta = pointerEvent.clientX - startX;
      const next =
        side === "right" ? startWidth + delta * 2 : startWidth - delta * 2;
      setFrameWidth(clampFrameWidth(next));
    };
    const end = (pointerEvent: PointerEvent) => {
      if (pointerEvent.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  function nudgeFrame(
    side: "left" | "right",
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.shiftKey ? 48 : 16;
    const outward =
      side === "left" ? event.key === "ArrowLeft" : event.key === "ArrowRight";
    setFrameWidth((current) =>
      clampFrameWidth(current + (outward ? step : -step)),
    );
  }

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  useEffect(() => {
    const caret = caretRef.current;
    const field = brailleRef.current;
    if (!caret || !field) return;
    const caretRect = caret.getBoundingClientRect();
    const fieldRect = field.getBoundingClientRect();
    if (caretRect.right > fieldRect.right)
      field.scrollLeft += caretRect.right - fieldRect.right + 8;
    else if (caretRect.left < fieldRect.left)
      field.scrollLeft -= fieldRect.left - caretRect.left + 8;
    if (caretRect.bottom > fieldRect.bottom)
      field.scrollTop += caretRect.bottom - fieldRect.bottom + 8;
    else if (caretRect.top < fieldRect.top)
      field.scrollTop -= fieldRect.top - caretRect.top + 8;
  }, [cursor, cells, active]);

  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 767px)");
    const touch = window.matchMedia(
      "(pointer: coarse) and (max-width: 1024px)",
    );
    const apply = () => {
      if (modeTouchedRef.current) return;
      const next: EncodeMode =
        narrow.matches || touch.matches ? "toggle-button" : "release";
      modeRef.current = next;
      setMode(next);
    };
    apply();
    narrow.addEventListener("change", apply);
    touch.addEventListener("change", apply);
    return () => {
      narrow.removeEventListener("change", apply);
      touch.removeEventListener("change", apply);
    };
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Tab") {
        const current = document.activeElement;
        const frame = frameRef.current;
        const inDialog =
          current instanceof Element && !!current.closest("dialog");
        const inPage =
          !current ||
          current === document.body ||
          current === document.documentElement ||
          (current instanceof Node && !!frame?.contains(current));
        if (frame && inPage && !inDialog) {
          event.preventDefault();
          const inField =
            current === keyboardRef.current ||
            (!!current && !!brailleRef.current?.contains(current));
          if (!inField) holdFocusRef.current();
        }
      }
      handlersRef.current.onKeyDown(event);
    }
    function onKeyUp(event: KeyboardEvent) {
      handlersRef.current.onKeyUp(event);
    }
    function onPaste(event: ClipboardEvent) {
      const node = brailleRef.current;
      if (!node || !node.contains(document.activeElement)) return;
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      event.preventDefault();
      apiRef.current.insertText(text);
    }
    function onWindowBlur() {
      handlersRef.current.cancel();
    }

    // Reprend le champ si le focus tombe ailleurs dans la page. Pas au retour
    // de la fenêtre : le panneau de la plage doit garder le sien.
    function onFocusIn(event: FocusEvent) {
      if (!document.hasFocus()) return;
      const frame = frameRef.current;
      const target = event.target;
      if (!(target instanceof Node) || !frame?.contains(target)) return;
      if (
        target === keyboardRef.current ||
        brailleRef.current?.contains(target)
      )
        return;
      if (target instanceof Element && target.closest("dialog, select")) return;
      holdFocusRef.current();
    }

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("paste", onPaste);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("blur", onWindowBlur);
      if (unknownTimer.current) window.clearTimeout(unknownTimer.current);
      if (pressTimerRef.current !== null)
        window.clearTimeout(pressTimerRef.current);
      if (releaseTimerRef.current !== null)
        window.clearTimeout(releaseTimerRef.current);
    };
  }, []);

  function remember(field: "keyboard" | "braille") {
    lastFieldRef.current = field;
    setLastField(field);
  }

  function focusHeldField() {
    const node =
      modeRef.current === "simulator" || lastFieldRef.current !== "braille"
        ? keyboardRef.current
        : brailleRef.current;
    if (!node || document.activeElement === node) return;
    node.focus({ preventScroll: true });
  }

  holdFocusRef.current = focusHeldField;

  /** Un clic hors des deux champs, d’un menu ou d’une fenêtre, ne prend pas le focus. */
  function keepFieldOnPress(event: {
    button: number;
    target: EventTarget | null;
    preventDefault(): void;
  }) {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      target.closest(
        "textarea, [data-testid='braille-input'], select, label, dialog",
      )
    )
      return;
    event.preventDefault();
  }

  function releaseSelect(event: { relatedTarget: EventTarget | null }) {
    const next = event.relatedTarget;
    if (
      next === keyboardRef.current ||
      (next instanceof Node && brailleRef.current?.contains(next))
    )
      return;
    if (next instanceof Element && next.closest("dialog")) return;
    focusHeldField();
  }

  function toggleFocus() {
    if (modeRef.current === "simulator" || lastFieldRef.current === "braille") {
      keyboardRef.current?.focus();
      return;
    }
    brailleRef.current?.focus();
  }

  function focusPane(
    field: "keyboard" | "braille",
    event: ReactPointerEvent<HTMLElement>,
  ) {
    const target = event.target as HTMLElement;
    if (
      target.closest(
        "button, textarea, select, a, input, summary, [role='textbox']",
      )
    )
      return;
    event.preventDefault();
    if (modeRef.current === "simulator" || field === "keyboard") {
      keyboardRef.current?.focus();
      return;
    }
    brailleRef.current?.focus();
  }

  function placeCursor(index: number) {
    commit(cellsRef.current, index);
    if (modeRef.current === "simulator") {
      remember("keyboard");
      setActive("keyboard");
      keyboardRef.current?.focus();
      return;
    }
    brailleRef.current?.focus();
  }

  const signByChar = new Map(table.signs.map((sign) => [sign.char, sign]));
  const chart = chartFor(table.signs);
  const pending =
    previewDots.length > 0 ? table.resolveChord(previewDots) : null;
  const tempoLabel =
    PRESS_TEMPOS.find((entry) => entry.ms === tempo)?.label ?? "Immédiat";
  const keyboardChord =
    mode === "toggle-button" &&
    previewDots.some((dot) => !toggleDots.includes(dot));
  const status = unknown
    ? "Accord inconnu."
    : previewDots.length === 0
      ? IDLE_HINT[mode]
      : !pending
        ? "Aucun signe."
        : mode === "toggle-button" && !keyboardChord
          ? "Encodez."
          : mode === "press"
            ? tempo === 0
              ? "À l’appui."
              : `Tempo ${tempoLabel}.`
            : `Relâchez : ${pending.char}`;
  const brailleBlank = trimCells(cells).length === 0;
  const keyboardBlank = draft.trim() === "";
  const simulating = mode === "simulator";
  const keyboardMarked = !simulating && active === "keyboard";
  const brailleMarked = !simulating && active === "braille";
  const chordLine = chordKeyLine(keyLegend);
  const exportTurns: ConversationTurn[] = [];
  for (const message of messages) {
    exportTurns.push({
      side: message.side,
      caption: message.side === "left" ? "Clavier" : "Braille",
      time: formatTime(message.at),
      text: message.text,
      cells:
        message.side === "right"
          ? (message.cells ??
            fileCellsFromText(message.text, (ch) => table.dotsForChar(ch)))
          : null,
    });
  }
  const canArchive = messages.length > 0;

  function exportConversation() {
    void conversationPdf(exportTurns, theme).then((blob) => {
      downloadBlob("vis-a-vis.pdf", blob);
    });
  }

  return (
    <div
      data-plage-manual
      data-plage-app="vis-a-vis"
      onPointerDown={keepFieldOnPress}
      onMouseDown={keepFieldOnPress}
      className="flex h-dvh justify-center overflow-hidden bg-bg"
    >
      <div
        ref={frameRef}
        style={{ "--vv-frame": `${frameWidth}px` } as CSSProperties}
        className="relative flex h-full w-full max-w-full flex-col overflow-hidden bg-bg font-sans text-fg md:w-(--vv-frame)"
      >
        <div
          role="separator"
          aria-orientation="vertical"
          title="Glisser pour changer la largeur."
          aria-label="Bord gauche"
          aria-valuemin={FRAME_MIN}
          aria-valuenow={frameWidth}
          tabIndex={-1}
          data-testid="frame-left"
          onPointerDown={(event) => startResize("left", event)}
          onKeyDown={(event) => nudgeFrame("left", event)}
          className="absolute inset-y-0 left-0 z-30 hidden w-3 cursor-ew-resize touch-none md:block"
        >
          <span className="vv-edge pointer-events-none absolute inset-y-0 left-0 w-[3px]" />
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          title="Glisser pour changer la largeur."
          aria-label="Bord droit"
          aria-valuemin={FRAME_MIN}
          aria-valuenow={frameWidth}
          tabIndex={-1}
          data-testid="frame-right"
          onPointerDown={(event) => startResize("right", event)}
          onKeyDown={(event) => nudgeFrame("right", event)}
          className="absolute inset-y-0 right-0 z-30 hidden w-3 cursor-ew-resize touch-none md:block"
        >
          <span className="vv-edge pointer-events-none absolute inset-y-0 right-0 w-[3px]" />
        </div>
        <p className="sr-only" aria-live="polite">
          {live}
        </p>
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="inline-flex shrink-0 rounded-lg border border-border bg-surface p-2"
              aria-hidden="true"
            >
              <DotGrid dots={[1, 2, 3, 6]} />
            </span>
            <div className="min-w-0">
              <h1 className="font-serif text-2xl leading-none">Vis-à-vis</h1>
              <p className="mt-1 text-sm leading-snug text-muted">
                Conversation locale, sans mémoire.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <DocButton
                  label="À propos"
                  title="Ouvrir le résumé de vis-à-vis."
                  headingId="about-title"
                >
                  <h2
                    id="about-title"
                    className="font-serif text-3xl leading-none"
                  >
                    À propos
                  </h2>
                  <div className="mt-4 flex flex-col gap-3 text-base leading-relaxed">
                    <p>
                      Vis-à-vis fait se répondre un clavier et une saisie
                      braille (en même temps), dans le navigateur. Le clavier
                      parle à gauche, le braille à droite. La page ne garde rien
                      : recharger l’efface. Exporter en fait une copie, sur cet
                      appareil.
                    </p>
                    <p>
                      La traduction suit la table choisie. Igel est celle de
                      départ. Une plage braille, pour l’instant, uniquement
                      simulée par l’extension Chrome Plage, affiche une fenêtre
                      de cellules et renvoie les touches.
                    </p>
                  </div>
                </DocButton>
                <DocButton
                  label="Utilisation"
                  title="Ouvrir le mode d’emploi."
                  headingId="use-title"
                >
                  <h2
                    id="use-title"
                    className="font-serif text-3xl leading-none"
                  >
                    Utilisation
                  </h2>
                  <ul className="mt-4 flex list-disc flex-col gap-2 pl-5 text-base leading-relaxed">
                    <li>
                      Écrivez dans le champ clavier, puis Envoyer ou Retour. Le
                      message se pose à gauche.
                    </li>
                    <li>
                      Composez l’accord dans le champ braille, puis Envoyer. Les
                      cellules se posent à droite.
                    </li>
                    <li>
                      Le focus reste dans le champ clavier ou le champ braille.
                      Il passe de l’un à l’autre au clic, ou avec Basculer.
                      Retour envoie le champ qui a le focus.
                    </li>
                    <li>
                      {chordLine} Le point 7, dans le même accord, donne la
                      majuscule. Le point 8 donne l’accent.
                    </li>
                    <li>
                      Les points à l’écran ne répondent qu’en mode interrupteurs
                      au bouton. On les allume, puis Encoder.
                    </li>
                    <li>
                      Relâchement, appui (avec le tempo) et interrupteurs au
                      relâchement se jouent au clavier.
                    </li>
                    <li>
                      Simulateur apparaît quand l’extension Chrome Plage est
                      présente. Le clavier reste alors le champ actif. L’accord
                      reçu est traduit avec la table. Un accord inconnu est
                      refusé. F1 de Plage envoie le braille.
                    </li>
                    <li>
                      Sortie vocale lit les messages du côté nommé, avec une
                      voix de femme. Rejouer reprend le dernier.
                    </li>
                    <li>
                      Écouter transcrit le micro en français, dans la page. Le
                      modèle se télécharge une fois.
                    </li>
                    <li>
                      Plage connectée ou Plage absente ouvre le choix de
                      l’afficheur.
                    </li>
                    <li>
                      Exporter porte sur le contenu du panneau de conversation.
                      Il reste grisé tant que ce panneau est vide, même si un
                      champ d’écriture contient du texte. Exporter crée
                      vis-a-vis.pdf comme le panneau de conversation : le même
                      ordre, le clavier à gauche, le braille à droite, avec les
                      couleurs, la police et le thème de la page. Après le
                      clic, le bouton affiche PDF pendant deux secondes. Il
                      devient gris, et le texte reste blanc.
                    </li>
                  </ul>
                </DocButton>
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid="toggle-theme"
            title={
              theme === "dark"
                ? "Activer le thème clair"
                : "Activer le thème sombre"
            }
            aria-label={
              theme === "dark"
                ? "Activer le thème clair"
                : "Activer le thème sombre"
            }
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            className="btn inline-flex size-11 shrink-0 items-center justify-center rounded-full"
          >
            {theme === "dark" ? (
              <Sun className="size-5" aria-hidden="true" />
            ) : (
              <Moon className="size-5" aria-hidden="true" />
            )}
          </button>
        </header>

        <div
          data-testid="speech-bar"
          className="grid shrink-0 grid-cols-2 gap-3 border-b border-border px-4 py-3"
        >
          <div className="flex min-w-0 gap-2">
            <button
              type="button"
              data-testid="keyboard-speech-out"
              title="Lire à voix haute chaque message envoyé depuis le braille."
              aria-pressed={hearBraille}
              aria-label="Sortie vocale du braille"
              onClick={() => toggleSpeech("left")}
              className="btn h-11 min-w-0 flex-1 rounded-lg px-2 text-sm font-medium"
            >
              Sortie vocale
            </button>
            <button
              type="button"
              data-testid="keyboard-replay"
              title="Réécouter le dernier message braille."
              aria-label="Rejouer le dernier message braille"
              disabled={!messages.some((message) => message.side === "right")}
              onClick={() => replayLast("right")}
              className="btn h-11 min-w-0 flex-1 rounded-lg px-2 text-sm font-medium"
            >
              Rejouer
            </button>
          </div>
          <div className="flex min-w-0 gap-2">
            <button
              type="button"
              data-testid="braille-speech-out"
              title="Lire à voix haute chaque message envoyé depuis le clavier."
              aria-pressed={hearKeyboard}
              aria-label="Sortie vocale du clavier"
              onClick={() => toggleSpeech("right")}
              className="btn h-11 min-w-0 flex-1 rounded-lg px-2 text-sm font-medium"
            >
              Sortie vocale
            </button>
            <button
              type="button"
              data-testid="braille-replay"
              title="Réécouter le dernier message du clavier."
              aria-label="Rejouer le dernier message clavier"
              disabled={!messages.some((message) => message.side === "left")}
              onClick={() => replayLast("left")}
              className="btn h-11 min-w-0 flex-1 rounded-lg px-2 text-sm font-medium"
            >
              Rejouer
            </button>
          </div>
          {speechNote ? (
            <p
              className="col-span-2 text-xs leading-snug text-muted"
              role="status"
            >
              {speechNote}
            </p>
          ) : null}
        </div>

        <div
          data-testid="log-panel"
          className="flex min-h-72 flex-1 flex-col overflow-hidden"
        >
          <div
            ref={logRef}
            data-testid="log"
            className="flex min-h-0 flex-1 flex-col overflow-y-auto"
          >
            <div className="mt-auto flex flex-col gap-4 px-4 py-6">
              {messages.length === 0 ? (
                <div className="mx-auto max-w-md py-8 text-center">
                  <p className="font-serif text-xl">Rien pour l’instant</p>
                  <p className="mt-2 text-sm leading-relaxed text-muted">
                    Le clavier pose ses messages à gauche. Le braille, à droite.
                    La page n’enregistre rien : un rechargement efface la
                    conversation. Exporter en fait une copie.
                  </p>
                </div>
              ) : (
                messages.map((message) => (
                  <article
                    key={message.id}
                    data-testid="message"
                    data-side={message.side}
                    data-text={message.text}
                    className={
                      "vv-msg flex w-full " +
                      (message.side === "left"
                        ? "justify-start"
                        : "justify-end")
                    }
                  >
                    <div className="w-fit max-w-full">
                      <div
                        className={
                          "mb-1 flex items-baseline gap-2 " +
                          (message.side === "right"
                            ? "justify-end"
                            : "justify-start")
                        }
                      >
                        <span className="text-xs font-medium tracking-wide text-muted uppercase">
                          {message.side === "left" ? "Clavier" : "Braille"}
                        </span>
                        <time
                          className="text-xs text-muted"
                          dateTime={message.at.toISOString()}
                        >
                          {formatTime(message.at)}
                        </time>
                      </div>
                      <div
                        className={
                          "rounded-2xl border px-3 py-2 " +
                          (message.side === "right"
                            ? "border-accent bg-bubble-right"
                            : "border-border bg-surface")
                        }
                      >
                        {message.side === "right" && message.cells ? (
                          <>
                            <span className="sr-only">{message.text}</span>
                            <div className="flex flex-wrap items-end gap-x-1 gap-y-2">
                              {message.cells.map((cell, index) => (
                                <Glyph key={index} cell={cell} />
                              ))}
                            </div>
                          </>
                        ) : (
                          <>
                            <p className="font-serif text-base leading-relaxed wrap-break-word whitespace-pre-wrap">
                              {message.text}
                            </p>
                          </>
                        )}
                      </div>
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>

          <FileActions
            disabled={!canArchive}
            exportTitle="Exporte le contenu du panneau de conversation dans vis-a-vis.pdf."
            onExport={exportConversation}
          />
        </div>

        <div className="max-h-[68dvh] shrink-0 overflow-y-auto border-t border-border">
          <div className="px-4 pt-3 pb-3">
            <button
              type="button"
              data-testid="toggle-focus"
              title={
                simulating
                  ? "En mode Simulateur, le clavier reste le champ actif."
                  : lastField === "braille"
                    ? "Donner le focus au clavier, sans envoyer."
                    : "Donner le focus au braille, sans envoyer."
              }
              disabled={simulating}
              onClick={toggleFocus}
              className="btn inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl text-sm font-semibold"
            >
              <ArrowLeftRight className="size-5" aria-hidden="true" />
              {lastField === "braille"
                ? "Basculer vers le clavier"
                : "Basculer vers le braille"}
            </button>

            <div className="mt-3 grid grid-cols-2 items-stretch gap-3">
              <section
                onPointerDown={(event) => focusPane("keyboard", event)}
                className={
                  "flex min-w-0 flex-col gap-2 rounded-xl border-2 bg-surface p-2 " +
                  (keyboardMarked ? "border-accent" : "border-border")
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-medium tracking-wide text-muted uppercase">
                    Clavier
                  </h2>
                  {simulating ? (
                    <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-semibold whitespace-nowrap text-accent-fg">
                      Clavier
                    </span>
                  ) : keyboardMarked ? (
                    <span className="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-fg">
                      Actif
                    </span>
                  ) : (
                    <span className="text-xs text-muted">à gauche</span>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="keyboard-listen"
                  title={
                    voice.phase !== "idle"
                      ? "Arrêter la transcription en cours."
                      : "Écouter le micro et transcrire une prise en français."
                  }
                  aria-pressed={voice.phase !== "idle"}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() =>
                    voice.phase === "idle" ? voice.listen() : voice.stop()
                  }
                  className="btn min-h-11 rounded-lg px-2 py-2 text-sm font-medium leading-tight"
                >
                  {voice.phase !== "idle" ? "Arrêter" : "Écouter"}
                </button>
                {insecureContext ? (
                  <p className="text-xs leading-snug text-muted">
                    Le micro est bloqué sur cette adresse. Ouvrez
                    http://localhost:8080/.
                  </p>
                ) : null}
                <p className="text-xs leading-snug text-muted">
                  Reconnaissance en français, dans l’application. Le modèle se
                  télécharge au premier usage, puis l’audio reste ici. Écouter
                  transcrit à l’arrêt.
                </p>
                {voice.status ? (
                  <p
                    data-testid="keyboard-voice-status"
                    className="text-xs leading-snug text-muted"
                    aria-live="polite"
                  >
                    {voice.status}
                  </p>
                ) : null}
                <textarea
                  ref={keyboardRef}
                  data-testid="keyboard-input"
                  value={draft}
                  rows={2}
                  title="Message au clavier. Retour l’envoie, sans changer le focus."
                  aria-label="Saisie clavier"
                  placeholder="Écrire au clavier…"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(event) => updateDraft(event.target.value)}
                  onFocus={() => {
                    remember("keyboard");
                    setActive("keyboard");
                  }}
                  onBlur={(event) => {
                    const next = event.relatedTarget;
                    if (
                      next instanceof Element &&
                      next.closest("select, dialog")
                    )
                      return;
                    if (modeRef.current === "simulator") {
                      setActive("keyboard");
                      return;
                    }
                    setActive((current) =>
                      current === "keyboard" ? null : current,
                    );
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.code !== "Enter" ||
                      event.shiftKey ||
                      event.nativeEvent.isComposing
                    )
                      return;
                    event.preventDefault();
                    sendKeyboard();
                  }}
                  className="min-h-16 w-full resize-none bg-transparent font-serif text-base leading-relaxed text-fg outline-none placeholder:text-muted"
                />
                <button
                  type="button"
                  data-testid="keyboard-send"
                  title="Envoyer le texte à gauche, et le traduire vers la plage."
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={sendKeyboard}
                  disabled={keyboardBlank}
                  className="btn mt-auto h-11 rounded-lg text-sm font-medium"
                >
                  Envoyer
                </button>
              </section>

              <section
                onPointerDown={(event) => focusPane("braille", event)}
                className={
                  "flex min-w-0 flex-col gap-2 rounded-xl border-2 bg-surface p-2 " +
                  (brailleMarked ? "border-accent" : "border-border")
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-medium tracking-wide text-muted uppercase">
                    Braille
                    <button
                      type="button"
                      data-testid="plage-link"
                      disabled={plageLink === "attente"}
                      title="Choisir une plage braille, simulateur ou afficheur réel."
                      aria-label="Choisir une plage braille"
                      onClick={() => {
                        void requestPlage();
                      }}
                      className="btn ml-2 rounded-md px-2 py-0.5 text-xs font-medium normal-case tracking-normal"
                    >
                      {plageLink === "ok"
                        ? "Plage connectée"
                        : plageLink === "absente"
                          ? "Plage absente"
                          : "Plage…"}
                    </button>
                  </h2>
                  {simulating ? (
                    <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-semibold whitespace-nowrap text-accent-fg">
                      Pavé numérique
                    </span>
                  ) : brailleMarked ? (
                    <span className="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-fg">
                      Actif
                    </span>
                  ) : (
                    <span className="text-xs text-muted">à droite</span>
                  )}
                </div>
                <p
                  data-testid="braille-status"
                  className={
                    "text-xs leading-snug " +
                    (unknown ? "text-fg" : "text-muted")
                  }
                >
                  <span className="font-serif text-lg leading-none text-fg">
                    {pending ? pending.char : "·"}
                  </span>
                  <span className="mt-1 block">{status}</span>
                </p>
                <div className="flex items-center gap-2">
                  {mode !== "simulator" ? (
                    <ChordCell dots={previewDots} char={pending?.char ?? ""} />
                  ) : null}
                  <div
                    ref={brailleRef}
                    data-testid="braille-input"
                    role="textbox"
                    aria-multiline="false"
                    title="Composer les accords ici. Le curseur se place au clic."
                    aria-label="Saisie braille par accords"
                    tabIndex={simulating ? -1 : 0}
                    onFocus={() => {
                      if (modeRef.current === "simulator") {
                        keyboardRef.current?.focus();
                        return;
                      }
                      focusedRef.current = true;
                      remember("braille");
                      setActive("braille");
                    }}
                    onBlur={(event) => {
                      const next = event.relatedTarget as HTMLElement | null;
                      if (next?.closest("[data-chord-control], select, dialog"))
                        return;
                      focusedRef.current = false;
                      cancelGesture();
                      setActive((current) =>
                        current === "braille" ? null : current,
                      );
                    }}
                    onMouseDown={(event) => {
                      const target = event.target as HTMLElement;
                      if (target.closest("[data-glyph]")) return;
                      event.preventDefault();
                      placeCursor(cellsRef.current.length);
                    }}
                    className="max-h-28 min-h-16 min-w-0 flex-1 overflow-auto rounded-lg outline-none"
                  >
                    <div className="flex min-h-16 flex-wrap items-end gap-x-1 gap-y-2">
                      {active === "braille" &&
                      cells.length === 0 &&
                      cursor === 0 ? (
                        <span
                          className="vv-caret"
                          ref={caretRef}
                          aria-hidden="true"
                        />
                      ) : null}
                      {cells.length === 0 ? (
                        <span className="font-serif text-base text-muted">
                          Accord braille…
                        </span>
                      ) : null}
                      {cells.map((cell, index) => (
                        <span key={index} className="inline-flex items-end">
                          {active === "braille" && cursor === index ? (
                            <span
                              className="vv-caret"
                              ref={caretRef}
                              aria-hidden="true"
                            />
                          ) : null}
                          <span
                            data-glyph
                            data-char={cell.ch}
                            onMouseDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              const rect =
                                event.currentTarget.getBoundingClientRect();
                              const after =
                                event.clientX >= rect.left + rect.width / 2;
                              placeCursor(after ? index + 1 : index);
                            }}
                          >
                            <Glyph cell={cell} />
                          </span>
                        </span>
                      ))}
                      {active === "braille" &&
                      cells.length > 0 &&
                      cursor === cells.length ? (
                        <span
                          className="vv-caret"
                          ref={caretRef}
                          aria-hidden="true"
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="braille-send"
                  title="Envoyer les cellules à droite."
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={sendBraille}
                  disabled={brailleBlank}
                  className="btn mt-auto h-11 rounded-lg text-sm font-medium"
                >
                  Envoyer
                </button>
              </section>
            </div>

            <div
              className={
                "mt-3 grid gap-2 " +
                (mode === "press" || BRAILLE_TABLES.length > 1
                  ? "sm:grid-cols-2"
                  : "")
              }
            >
              {BRAILLE_TABLES.length > 1 ? (
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-medium tracking-wide text-muted uppercase">
                    Table
                  </span>
                  <select
                    data-testid="braille-table"
                    title="Table qui traduit les accords et le texte envoyé."
                    value={table.id}
                    onChange={(event) => {
                      setTableId(event.target.value);
                      focusHeldField();
                    }}
                    onBlur={releaseSelect}
                    className="h-11 w-full rounded-lg border border-border bg-bg px-3 text-base text-fg"
                  >
                    {BRAILLE_TABLES.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {tableChoiceLabel(entry)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium tracking-wide text-muted uppercase">
                  Mode braille
                </span>
                <select
                  data-testid="braille-mode"
                  title="Façon de former un accord, ou saisie par la plage."
                  value={mode}
                  onChange={(event) => {
                    changeMode(event.target.value as EncodeMode);
                    focusHeldField();
                  }}
                  onBlur={releaseSelect}
                  className="h-11 w-full rounded-lg border border-border bg-bg px-3 text-base text-fg"
                >
                  {ENCODE_MODES.filter(
                    (entry) => entry.id !== "simulator" || plageLink === "ok",
                  ).map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.label}
                    </option>
                  ))}
                </select>
              </label>
              {mode === "press" ? (
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-medium tracking-wide text-muted uppercase">
                    Tempo d’appui
                  </span>
                  <select
                    data-testid="braille-tempo"
                    title="Délai qui groupe les points d’un même accord."
                    value={tempo}
                    onChange={(event) => {
                      changeTempo(Number(event.target.value));
                      focusHeldField();
                    }}
                    onBlur={releaseSelect}
                    className="h-11 w-full rounded-lg border border-border bg-bg px-3 text-base text-fg"
                  >
                    {PRESS_TEMPOS.map((entry) => (
                      <option key={entry.ms} value={entry.ms}>
                        {entry.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            <div className="mt-3 grid grid-cols-4 gap-2 sm:mx-auto sm:max-w-md sm:grid-cols-8">
              {CHORD_KEYS.map((key) => {
                const latched =
                  (mode === "toggle-release" || mode === "toggle-button") &&
                  previewDots.includes(key.dot);
                return (
                  <button
                    key={key.code}
                    type="button"
                    tabIndex={-1}
                    data-chord-control
                    data-testid={`dot-${key.dot}`}
                    data-down={latched ? "1" : "0"}
                    title={`Point ${key.dot}, touche ${keyLegend[key.code] ?? key.qwerty}. Seulement en interrupteurs au bouton.`}
                    aria-pressed={latched}
                    aria-label={`Point ${key.dot}`}
                    disabled={mode !== "toggle-button"}
                    onPointerDown={(event) => {
                      if (mode !== "toggle-button") return;
                      event.preventDefault();
                      try {
                        event.currentTarget.setPointerCapture(event.pointerId);
                      } catch {
                        /* événement non capturable */
                      }
                      pressSource(`ptr-${event.pointerId}`, key.dot);
                    }}
                    onPointerUp={(event) =>
                      releaseSource(`ptr-${event.pointerId}`)
                    }
                    onPointerCancel={(event) =>
                      releaseSource(`ptr-${event.pointerId}`)
                    }
                    className="btn chord-key flex h-11 touch-none flex-col items-center justify-center rounded-lg select-none"
                  >
                    <span className="text-sm leading-none font-medium">
                      {keyLegend[key.code] ?? key.qwerty}
                    </span>
                    <span className="mt-1 text-xs">{key.dot}</span>
                  </button>
                );
              })}
            </div>
            {mode === "toggle-button" ? (
              <button
                type="button"
                data-chord-control
                data-testid="braille-encode"
                title="Insérer dans le champ l’accord dont les points sont allumés."
                onPointerDown={(event) => event.preventDefault()}
                onClick={encodeToggles}
                disabled={toggleDots.length === 0}
                className="btn mt-2 h-11 w-full rounded-lg text-sm font-semibold"
              >
                Encoder
              </button>
            ) : null}
            <p className="mt-2 text-xs leading-snug text-muted">
              Les points à l'écran ne se touchent qu'en mode interrupteurs au
              bouton. Le point 7, dans le même accord, donne la majuscule. Le
              point 8, dans le même accord, donne l’accent ou le signe.{" "}
              {chordLine} Le mode Simulateur n’apparaît que si une plage braille
              WebHID est branchée. Le même lien sert pour Plage et pour un vrai
              afficheur. Un accord reçu est alors traduit avec la table choisie.
              L’envoi du clavier transmet les accords de ce texte, selon la même
              table. Retour du clavier principal envoie le champ qui a le focus,
              sans le déplacer. F1 de Plage envoie le braille. Entrée du pavé
              numérique fait de même quand le mapping Plage est actif.
            </p>
          </div>

          <details className="group border-t border-border">
            <summary
              title="Ouvrir la table et insérer un signe d’un clic."
              className="flex items-center justify-between gap-3 px-4 py-3 text-sm font-medium"
            >
              Table {tableChoiceLabel(table)}
              <ChevronDown
                className="size-4 text-muted group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="flex flex-col gap-4 px-4 pb-4">
              {chart.map((section) => (
                <section key={section.label}>
                  <h3 className="mb-2 text-xs font-medium tracking-wide text-muted uppercase">
                    {section.label}
                  </h3>
                  <div className="grid grid-cols-10 gap-0.5 sm:gap-1">
                    {section.rows.flat().map((char, index) =>
                      char && signByChar.has(char) ? (
                        <button
                          key={`${section.label}-${index}`}
                          type="button"
                          data-chart-char={char}
                          title={`Insérer ${char}, points ${signByChar.get(char)?.dots.join("-") ?? ""}.`}
                          aria-label={`Insérer ${char}`}
                          onPointerDown={(event) => event.preventDefault()}
                          onClick={() => insertFromChart(char)}
                          className="btn flex min-w-0 flex-col items-center gap-1 rounded-md py-1"
                        >
                          <DotGrid
                            dots={signByChar.get(char)?.dots ?? []}
                            compact
                          />
                          <span className="font-serif text-sm leading-none">
                            {char}
                          </span>
                        </button>
                      ) : (
                        <span
                          key={`${section.label}-vide-${index}`}
                          aria-hidden="true"
                        />
                      ),
                    )}
                  </div>
                </section>
              ))}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}

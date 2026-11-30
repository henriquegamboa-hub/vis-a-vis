import { parseTextTable } from "@/lib/text-table";

export type SignGroup = "lettre" | "accent" | "chiffre" | "signe";

export type Sign = {
  dots: number[];
  char: string;
  group: SignGroup;
};

export type ChordHit = {
  char: string;
  dots: number[];
};

/** Une table .ttb du dossier tables/, prête à l’emploi. */
export type BrailleCatalog = {
  id: string;
  name: string;
  signs: Sign[];
  resolveChord(rawDots: number[]): ChordHit | null;
  dotsForChar(char: string): number[] | null;
};

const bundledTables = import.meta.glob("../../tables/**/*.{ttb,tti}", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;

const sources = new Map<string, string>();
for (const [key, source] of Object.entries(bundledTables)) {
  sources.set(tablePath(key), source);
}

function tablePath(globKey: string): string {
  const norm = globKey.replaceAll("\\", "/");
  const marker = "/tables/";
  const at = norm.lastIndexOf(marker);
  return at >= 0 ? norm.slice(at + marker.length) : (norm.split("/").pop() ?? norm);
}

function readTable(path: string): string {
  const source = sources.get(path);
  if (source === undefined) throw new Error(`Table introuvable : tables/${path}`);
  return source;
}

function signGroup(char: string): SignGroup {
  if (/^\p{Nd}$/u.test(char)) return "chiffre";
  if (/^[A-Za-z]$/.test(char)) return "lettre";
  if (/^\p{L}$/u.test(char)) return "accent";
  return "signe";
}

function compileTable(path: string): BrailleCatalog {
  const parsed = parseTextTable(readTable(path), path, readTable);
  const signs: Sign[] = parsed.entries
    .filter((entry) => entry.show && entry.dots.length > 0)
    .map((entry) => ({ dots: entry.dots, char: entry.char, group: signGroup(entry.char) }));
  const signOf = new Map(signs.map((sign) => [sign.char, sign]));
  const byKey = new Map<string, Sign>();
  const byChar = new Map<string, number[]>();

  for (const entry of parsed.entries) {
    if (entry.show) {
      if (byChar.has(entry.char)) throw new Error(`Caractère en double : ${entry.char} (${path})`);
      byChar.set(entry.char, entry.dots);
    }
    if (!entry.enter) continue;
    const sign = signOf.get(entry.char);
    if (sign) byKey.set(entry.dots.join("-"), sign);
  }

  const apostrophe = byChar.get("'");
  if (apostrophe) {
    if (!byChar.has("’")) byChar.set("’", apostrophe);
    if (!byChar.has("‘")) byChar.set("‘", apostrophe);
  }

  return {
    id: path,
    name: parsed.name,
    signs,
    resolveChord(rawDots: number[]): ChordHit | null {
      const unique = [...new Set(rawDots)].filter((dot) => dot >= 1 && dot <= 8).sort((a, b) => a - b);
      if (unique.length === 0) return null;
      const found = byKey.get(unique.join("-"));
      if (!found) return null;
      return { char: found.char, dots: found.dots };
    },
    dotsForChar(char: string): number[] | null {
      return byChar.get(char) ?? null;
    },
  };
}

const selectable = [...sources.keys()].filter((path) => path.toLowerCase().endsWith(".ttb"));
if (selectable.length === 0) throw new Error("Aucune table .ttb dans tables/");

const compiled = selectable.map(compileTable);

function isIgelFile(table: BrailleCatalog): boolean {
  return table.id.split("/").pop()?.toLowerCase() === "igel.ttb";
}

const igel = compiled.find(isIgelFile) ?? compiled.find((table) => table.name.toLowerCase() === "igel");

/** Table affichée au démarrage. */
export const DEFAULT_BRAILLE_TABLE_ID = (igel ?? compiled[0]).id;

compiled.sort((a, b) => {
  if (a.id === DEFAULT_BRAILLE_TABLE_ID) return -1;
  if (b.id === DEFAULT_BRAILLE_TABLE_ID) return 1;
  return a.name.localeCompare(b.name, "fr") || a.id.localeCompare(b.id, "fr");
});

/** Toutes les tables .ttb du dossier. Les .tti servent seulement aux inclusions. */
export const BRAILLE_TABLES: BrailleCatalog[] = compiled;

/** Positions physiques, rangée d’appui, comme une machine Perkins. */
export const CHORD_KEYS: { code: string; qwerty: string; azerty: string; dot: number }[] = [
  { code: "KeyA", qwerty: "A", azerty: "Q", dot: 7 },
  { code: "KeyS", qwerty: "S", azerty: "S", dot: 3 },
  { code: "KeyD", qwerty: "D", azerty: "D", dot: 2 },
  { code: "KeyF", qwerty: "F", azerty: "F", dot: 1 },
  { code: "KeyJ", qwerty: "J", azerty: "J", dot: 4 },
  { code: "KeyK", qwerty: "K", azerty: "K", dot: 5 },
  { code: "KeyL", qwerty: "L", azerty: "L", dot: 6 },
  { code: "Semicolon", qwerty: ";", azerty: "M", dot: 8 },
];

export const CODE_TO_DOT: Record<string, number> = Object.fromEntries(
  CHORD_KEYS.map((key) => [key.code, key.dot]),
);

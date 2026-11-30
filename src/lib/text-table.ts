/** Une entrée lue dans une table de caractères BRLTTY (.ttb / .tti). */
export type TextTableEntry = {
  char: string;
  dots: number[];
  /** Produit par un accord. Le premier `char` ou `input` de la cellule gagne. */
  enter: boolean;
  /** Peut s’afficher. `char` et `glyph` oui, `input` non. */
  show: boolean;
};

export type TextTable = {
  name: string;
  entries: TextTableEntry[];
};

type Cursor = {
  text: string;
  index: number;
  line: number;
  path: string;
};

type Alias = {
  from: string;
  to: string;
  path: string;
  line: number;
};

/**
 * Lit une table de caractères BRLTTY.
 * `readInclude` reçoit un chemin relatif au dossier `tables/`.
 * Le nom affiché est la ligne `# name …` du fichier de tête, sinon le nom du fichier.
 */
export function parseTextTable(
  source: string,
  path: string,
  readInclude: (path: string) => string,
): TextTable {
  const entries: TextTableEntry[] = [];
  const byChar = new Map<string, TextTableEntry>();
  const entered = new Set<string>();
  const aliases: Alias[] = [];
  let name = "";

  const load = (filePath: string, stack: string[], initial?: string) => {
    if (stack.includes(filePath)) {
      fail(filePath, 0, `Inclusion en boucle : ${[...stack, filePath].join(" → ")}`);
    }
    const text = (initial ?? readInclude(filePath)).replace(/^\uFEFF/, "");
    stack.push(filePath);
    const root = stack.length === 1;
    let lineNo = 0;
    for (const raw of text.split(/\r?\n/)) {
      lineNo += 1;
      const line = raw.trim();
      if (line === "") continue;
      if (line.startsWith("#")) {
        if (root && name === "") {
          const named = /^#\s*name\s+(.+)$/i.exec(line);
          if (named) name = named[1].trim();
        }
        continue;
      }
      const cursor: Cursor = { text: raw, index: 0, line: lineNo, path: filePath };
      skipSpace(cursor);
      const opcode = readWord(cursor);
      if (opcode === "include") {
        load(joinTablePath(filePath, parsePath(cursor)), stack);
        continue;
      }
      if (opcode === "alias") {
        const from = parseCharacter(cursor);
        const to = parseCharacter(cursor);
        expectEnd(cursor);
        aliases.push({ from, to, path: filePath, line: cursor.line });
        continue;
      }
      if (opcode === "char" || opcode === "glyph" || opcode === "input" || opcode === "byte") {
        const character = parseCharacter(cursor);
        const dots = parseDots(cursor);
        expectEnd(cursor);
        addEntry(entries, byChar, entered, filePath, cursor.line, character, dots, opcode);
        continue;
      }
      fail(filePath, cursor.line, `Directive non prise en charge : ${opcode}`);
    }
    stack.pop();
  };

  load(path, [], source);
  applyAliases(entries, byChar, entered, aliases);

  return { name: name.trim() || defaultName(path), entries };
}

function addEntry(
  entries: TextTableEntry[],
  byChar: Map<string, TextTableEntry>,
  entered: Set<string>,
  path: string,
  line: number,
  character: string,
  dots: number[],
  opcode: string,
) {
  if (byChar.has(character)) {
    fail(path, line, `Caractère en double : ${character}`);
  }
  const key = dots.join("-");
  const show = opcode === "char" || opcode === "glyph" || opcode === "byte";
  const wantsKey = (opcode === "char" || opcode === "byte" || opcode === "input") && dots.length > 0;
  const enter = wantsKey && !entered.has(key);
  if (enter) entered.add(key);
  const entry: TextTableEntry = { char: character, dots, enter, show };
  entries.push(entry);
  byChar.set(character, entry);
}

function applyAliases(
  entries: TextTableEntry[],
  byChar: Map<string, TextTableEntry>,
  entered: Set<string>,
  aliases: Alias[],
) {
  for (const alias of aliases) {
    if (byChar.has(alias.from)) {
      fail(alias.path, alias.line, `Caractère en double : ${alias.from}`);
    }
    const target = byChar.get(alias.to);
    if (!target || !target.show) {
      fail(alias.path, alias.line, `Alias sans caractère cible : ${alias.to}`);
    }
    const key = target.dots.join("-");
    const enter = target.dots.length > 0 && !entered.has(key);
    if (enter) entered.add(key);
    const entry: TextTableEntry = { char: alias.from, dots: target.dots, enter, show: true };
    entries.push(entry);
    byChar.set(alias.from, entry);
  }
}

function defaultName(path: string): string {
  const stem = path.split("/").pop()?.replace(/\.(ttb|tti)$/i, "") ?? "Table";
  return stem.charAt(0).toLocaleUpperCase("fr-FR") + stem.slice(1);
}

function joinTablePath(from: string, spec: string): string {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const parts: string[] = [];
  for (const part of `${dir}/${spec}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) fail(from, 0, `Inclusion hors du dossier tables : ${spec}`);
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

function fail(path: string, line: number, message: string): never {
  const where = line > 0 ? `${path}:${line}` : path;
  throw new Error(`${message} (${where})`);
}

function skipSpace(cursor: Cursor) {
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    if (ch !== " " && ch !== "\t") return;
    cursor.index += 1;
  }
}

function readWord(cursor: Cursor): string {
  skipSpace(cursor);
  const start = cursor.index;
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    if (ch === " " || ch === "\t" || ch === "#") break;
    cursor.index += 1;
  }
  if (start === cursor.index) fail(cursor.path, cursor.line, "Directive manquante");
  return cursor.text.slice(start, cursor.index);
}

function expectEnd(cursor: Cursor) {
  skipSpace(cursor);
  if (cursor.index < cursor.text.length && cursor.text[cursor.index] !== "#") {
    fail(cursor.path, cursor.line, `Texte en trop : ${cursor.text.slice(cursor.index).trim()}`);
  }
}

function parsePath(cursor: Cursor): string {
  skipSpace(cursor);
  let path = "";
  while (cursor.index < cursor.text.length && cursor.text[cursor.index] !== "#") {
    const ch = cursor.text[cursor.index];
    if (ch === "\\" && cursor.text[cursor.index + 1] === "s") {
      path += " ";
      cursor.index += 2;
      continue;
    }
    if (ch === "\\" && cursor.text[cursor.index + 1] === "\\") {
      path += "\\";
      cursor.index += 2;
      continue;
    }
    path += ch;
    cursor.index += 1;
  }
  path = path.trim();
  if (path === "") fail(cursor.path, cursor.line, "Fichier manquant");
  return path;
}

function parseCharacter(cursor: Cursor): string {
  skipSpace(cursor);
  if (cursor.index >= cursor.text.length || cursor.text[cursor.index] === "#") {
    fail(cursor.path, cursor.line, "Caractère manquant");
  }
  if (cursor.text[cursor.index] !== "\\") {
    const char = String.fromCodePoint(cursor.text.codePointAt(cursor.index) ?? 0);
    cursor.index += char.length;
    return char;
  }
  cursor.index += 1;
  const mark = cursor.text[cursor.index];
  cursor.index += 1;
  if (mark === "\\") return "\\";
  if (mark === "s") return " ";
  if (mark === "t") return "\t";
  if (mark === "#") return "#";
  if (mark === "x" || mark === "X") return String.fromCharCode(readHex(cursor, 2));
  if (mark === "u") return String.fromCodePoint(readHex(cursor, 4));
  if (mark === "U") return String.fromCodePoint(readHex(cursor, 8));
  if (mark === "<") fail(cursor.path, cursor.line, "Nom Unicode non pris en charge");
  if (mark === "{") fail(cursor.path, cursor.line, "Variable non prise en charge");
  fail(cursor.path, cursor.line, `Échappement inconnu : \\${mark ?? ""}`);
}

function readHex(cursor: Cursor, count: number): number {
  const hex = cursor.text.slice(cursor.index, cursor.index + count);
  if (!new RegExp(`^[0-9A-Fa-f]{${count}}$`).test(hex)) {
    fail(cursor.path, cursor.line, `Hexadécimal incomplet : \\${hex}`);
  }
  cursor.index += count;
  return Number.parseInt(hex, 16);
}

function parseDots(cursor: Cursor): number[] {
  skipSpace(cursor);
  if (cursor.index >= cursor.text.length || cursor.text[cursor.index] === "#") {
    fail(cursor.path, cursor.line, "Points manquants");
  }
  if (cursor.text[cursor.index] === "(") {
    cursor.index += 1;
    const dots: number[] = [];
    while (cursor.index < cursor.text.length && cursor.text[cursor.index] !== ")") {
      const ch = cursor.text[cursor.index];
      cursor.index += 1;
      if (ch === " " || ch === "\t") continue;
      if (ch < "1" || ch > "8") fail(cursor.path, cursor.line, `Point invalide : ${ch}`);
      dots.push(Number(ch));
    }
    if (cursor.text[cursor.index] !== ")") fail(cursor.path, cursor.line, "Parenthèse fermante manquante");
    cursor.index += 1;
    return sortedDots(cursor, dots);
  }
  const start = cursor.index;
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    if (ch === " " || ch === "\t" || ch === "#") break;
    cursor.index += 1;
  }
  const token = cursor.text.slice(start, cursor.index);
  if (token === "0") return [];
  if (!/^[1-8]+$/.test(token)) fail(cursor.path, cursor.line, `Points invalides : ${token}`);
  return sortedDots(cursor, [...token].map(Number));
}

function sortedDots(cursor: Cursor, dots: number[]): number[] {
  const seen = new Set<number>();
  for (const dot of dots) {
    if (seen.has(dot)) fail(cursor.path, cursor.line, `Point répété : ${dot}`);
    seen.add(dot);
  }
  return [...seen].sort((a, b) => a - b);
}

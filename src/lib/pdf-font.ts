export type PdfFont = {
  name: string;
  unitsPerEm: number;
  ascent: number;
  descent: number;
  bbox: [number, number, number, number];
  bytes: Uint8Array;
  glyphId(codePoint: number): number;
  advance(glyphId: number): number;
  unicodeByGlyph: Map<number, number>;
};

type FontFace = {
  latin: PdfFont;
  latinExt: PdfFont;
};

export type UiFonts = {
  serif: FontFace;
  sans: FontFace;
};

import newsreaderLatin from "@fontsource/newsreader/files/newsreader-latin-400-normal.woff?url";
import newsreaderLatinExt from "@fontsource/newsreader/files/newsreader-latin-ext-400-normal.woff?url";
import sourceSansLatin from "@fontsource/source-sans-3/files/source-sans-3-latin-500-normal.woff?url";
import sourceSansLatinExt from "@fontsource/source-sans-3/files/source-sans-3-latin-ext-500-normal.woff?url";

let fontsPromise: Promise<UiFonts> | null = null;

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset);
}

function i16(view: DataView, offset: number): number {
  return view.getInt16(offset);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset);
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const stream = new Blob([copy])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pad4(length: number): number {
  return (length + 3) & ~3;
}

function checksum(bytes: Uint8Array): number {
  let sum = 0;
  const padded = pad4(bytes.length);
  for (let offset = 0; offset < padded; offset += 4) {
    const b0 = bytes[offset] ?? 0;
    const b1 = bytes[offset + 1] ?? 0;
    const b2 = bytes[offset + 2] ?? 0;
    const b3 = bytes[offset + 3] ?? 0;
    sum = (sum + ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)) >>> 0;
  }
  return sum;
}

async function unpackWoff(buffer: ArrayBuffer): Promise<Uint8Array> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (u32(view, 0) !== 0x774f4646) throw new Error("Police WOFF attendue.");
  const numTables = u16(view, 12);
  const tables: { tag: string; data: Uint8Array }[] = [];
  for (let index = 0; index < numTables; index += 1) {
    const entry = 44 + index * 20;
    const tag = String.fromCharCode(
      bytes[entry],
      bytes[entry + 1],
      bytes[entry + 2],
      bytes[entry + 3],
    );
    const offset = u32(view, entry + 4);
    const compLength = u32(view, entry + 8);
    const origLength = u32(view, entry + 12);
    const slice = bytes.subarray(offset, offset + compLength);
    const data =
      compLength < origLength ? await inflate(slice) : slice.slice();
    if (data.length !== origLength) throw new Error(`Table ${tag} incomplète.`);
    tables.push({ tag, data });
  }
  tables.sort((a, b) => (a.tag < b.tag ? -1 : 1));

  const headerSize = 12 + tables.length * 16;
  let cursor = headerSize;
  const placed = tables.map((table) => {
    const offset = cursor;
    cursor += pad4(table.data.length);
    return { ...table, offset };
  });
  const out = new Uint8Array(cursor);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, u32(view, 4));
  outView.setUint16(4, tables.length);
  const entrySelector = Math.floor(Math.log2(tables.length));
  const searchRange = 2 ** entrySelector * 16;
  outView.setUint16(6, searchRange);
  outView.setUint16(8, entrySelector);
  outView.setUint16(10, tables.length * 16 - searchRange);
  placed.forEach((table, index) => {
    const entry = 12 + index * 16;
    for (let i = 0; i < 4; i += 1) out[entry + i] = table.tag.charCodeAt(i);
    outView.setUint32(entry + 4, checksum(table.data));
    outView.setUint32(entry + 8, table.offset);
    outView.setUint32(entry + 12, table.data.length);
    out.set(table.data, table.offset);
  });
  const head = placed.find((table) => table.tag === "head");
  if (head) {
    outView.setUint32(head.offset + 8, 0);
    outView.setUint32(head.offset + 8, (0xb1b0afba - checksum(out)) >>> 0);
  }
  return out;
}

function tableMap(bytes: Uint8Array): Map<string, { offset: number; length: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = u16(view, 4);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let index = 0; index < numTables; index += 1) {
    const entry = 12 + index * 16;
    const tag = String.fromCharCode(
      bytes[entry],
      bytes[entry + 1],
      bytes[entry + 2],
      bytes[entry + 3],
    );
    tables.set(tag, {
      offset: u32(view, entry + 8),
      length: u32(view, entry + 12),
    });
  }
  return tables;
}

function readCmap(
  bytes: Uint8Array,
  offset: number,
): { glyphByCode: Map<number, number>; unicodeByGlyph: Map<number, number> } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const num = u16(view, offset + 2);
  let chosen = -1;
  let chosenScore = -1;
  for (let index = 0; index < num; index += 1) {
    const record = offset + 4 + index * 8;
    const platform = u16(view, record);
    const encoding = u16(view, record + 2);
    const sub = u32(view, record + 4);
    const score =
      platform === 3 && encoding === 10
        ? 3
        : platform === 3 && encoding === 1
          ? 2
          : platform === 0
            ? 1
            : 0;
    if (score > chosenScore) {
      chosenScore = score;
      chosen = offset + sub;
    }
  }
  if (chosen < 0) throw new Error("Table cmap absente.");
  const format = u16(view, chosen);
  const glyphByCode = new Map<number, number>();
  const unicodeByGlyph = new Map<number, number>();
  const remember = (code: number, glyph: number) => {
    if (glyph === 0) return;
    glyphByCode.set(code, glyph);
    if (!unicodeByGlyph.has(glyph)) unicodeByGlyph.set(glyph, code);
  };
  if (format === 4) {
    const segCount = u16(view, chosen + 6) / 2;
    const endOff = chosen + 14;
    const startOff = endOff + segCount * 2 + 2;
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;
    for (let index = 0; index < segCount; index += 1) {
      const end = u16(view, endOff + index * 2);
      const start = u16(view, startOff + index * 2);
      const delta = i16(view, deltaOff + index * 2);
      const range = u16(view, rangeOff + index * 2);
      for (let code = start; code <= end; code += 1) {
        let glyph = 0;
        if (range === 0) glyph = (code + delta) & 0xffff;
        else {
          const glyphOffset =
            rangeOff + index * 2 + range + (code - start) * 2;
          const raw = u16(view, glyphOffset);
          glyph = raw === 0 ? 0 : (raw + delta) & 0xffff;
        }
        remember(code, glyph);
      }
    }
  } else if (format === 12) {
    const groups = u32(view, chosen + 12);
    for (let index = 0; index < groups; index += 1) {
      const group = chosen + 16 + index * 12;
      const start = u32(view, group);
      const end = u32(view, group + 4);
      const startGlyph = u32(view, group + 8);
      for (let code = start; code <= end; code += 1) {
        remember(code, startGlyph + (code - start));
      }
    }
  } else {
    throw new Error(`Format cmap ${format} non pris en charge.`);
  }
  return { glyphByCode, unicodeByGlyph };
}

function parseSfnt(bytes: Uint8Array, name: string): PdfFont {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = tableMap(bytes);
  const head = tables.get("head");
  const hhea = tables.get("hhea");
  const hmtx = tables.get("hmtx");
  const maxp = tables.get("maxp");
  const cmap = tables.get("cmap");
  if (!head || !hhea || !hmtx || !maxp || !cmap) {
    throw new Error(`Police ${name} incomplète.`);
  }
  const unitsPerEm = u16(view, head.offset + 18);
  const numGlyphs = u16(view, maxp.offset + 4);
  const numberOfHMetrics = u16(view, hhea.offset + 34);
  const advances: number[] = [];
  for (let glyph = 0; glyph < numGlyphs; glyph += 1) {
    const metric = Math.min(glyph, numberOfHMetrics - 1);
    advances.push(u16(view, hmtx.offset + metric * 4));
  }
  const { glyphByCode, unicodeByGlyph } = readCmap(bytes, cmap.offset);
  return {
    name,
    unitsPerEm,
    ascent: i16(view, hhea.offset + 4),
    descent: i16(view, hhea.offset + 6),
    bbox: [
      i16(view, head.offset + 36),
      i16(view, head.offset + 38),
      i16(view, head.offset + 40),
      i16(view, head.offset + 42),
    ],
    bytes,
    glyphId(codePoint) {
      return glyphByCode.get(codePoint) ?? 0;
    },
    advance(glyphId) {
      return advances[glyphId] ?? advances[0] ?? 0;
    },
    unicodeByGlyph,
  };
}

async function loadFont(url: string, name: string): Promise<PdfFont> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Police ${name} introuvable.`);
  const sfnt = await unpackWoff(await response.arrayBuffer());
  return parseSfnt(sfnt, name);
}

export function loadUiFonts(): Promise<UiFonts> {
  if (!fontsPromise) {
    fontsPromise = Promise.all([
      loadFont(newsreaderLatin, "Newsreader"),
      loadFont(newsreaderLatinExt, "NewsreaderExt"),
      loadFont(sourceSansLatin, "SourceSans3"),
      loadFont(sourceSansLatinExt, "SourceSans3Ext"),
    ]).then(([serif, serifExt, sans, sansExt]) => ({
      serif: { latin: serif, latinExt: serifExt },
      sans: { latin: sans, latinExt: sansExt },
    }));
  }
  return fontsPromise;
}

export function pickFont(face: FontFace, codePoint: number): PdfFont {
  if (face.latin.glyphId(codePoint) !== 0) return face.latin;
  if (face.latinExt.glyphId(codePoint) !== 0) return face.latinExt;
  return face.latin;
}

export function textWidth(face: FontFace, text: string, size: number): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const font = pickFont(face, code);
    width += (font.advance(font.glyphId(code)) * size) / font.unitsPerEm;
  }
  return width;
}

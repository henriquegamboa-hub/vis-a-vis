import type { ConversationTurn, FileCell } from "@/lib/files";
import {
  loadUiFonts,
  pickFont,
  textWidth,
  type PdfFont,
  type UiFonts,
} from "@/lib/pdf-font";

export type PdfTheme = "dark" | "light";

type Rgb = readonly [number, number, number];

type Palette = {
  bg: Rgb;
  surface: Rgb;
  bubbleRight: Rgb;
  border: Rgb;
  ink: Rgb;
  muted: Rgb;
  accent: Rgb;
  dot: Rgb;
};

type FontSlot = {
  key: string;
  font: PdfFont;
  used: Set<number>;
};

function rgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return [
    ((value >> 16) & 255) / 255,
    ((value >> 8) & 255) / 255,
    (value & 255) / 255,
  ];
}

/** Couleurs de styles.css, celles du panneau de conversation. */
const PALETTES: Record<PdfTheme, Palette> = {
  dark: {
    bg: rgb("#121410"),
    surface: rgb("#1c1f1a"),
    bubbleRight: rgb("#2a2318"),
    border: rgb("#2e322c"),
    ink: rgb("#f3efe6"),
    muted: rgb("#a39e92"),
    accent: rgb("#e2a45a"),
    dot: rgb("#4a4e46"),
  },
  light: {
    bg: rgb("#f3efe6"),
    surface: rgb("#fffdf8"),
    bubbleRight: rgb("#f6ead8"),
    border: rgb("#e0d9cc"),
    ink: rgb("#1c1a16"),
    muted: rgb("#5f5a52"),
    accent: rgb("#8d4f14"),
    dot: rgb("#c9c1b3"),
  },
};

function paint(color: Rgb, stroke = false): string {
  return `${color.map((channel) => channel.toFixed(3)).join(" ")} ${stroke ? "RG" : "rg"}`;
}

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;
const BUBBLE_MAX = CONTENT_W * 0.78;
const PAD_X = 10;
const PAD_Y = 8;
const RADIUS = 12;
const GAP = 14;
const LABEL_SIZE = 9;
const TEXT_SIZE = 12;
const TEXT_LEADING = 16;
const GLYPH_W = 20;
const GLYPH_H = 35;
const GLYPH_ROW_GAP = 8;
const SPACE_W = 10;
const DOT = 2.1;
const DOT_GRID = [1, 4, 2, 5, 3, 6, 7, 8] as const;

function encoder(): TextEncoder {
  return new TextEncoder();
}

function ascii(text: string): Uint8Array {
  return encoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function circle(cx: number, cy: number, r: number): string {
  const k = 0.5522847498 * r;
  return [
    `${cx.toFixed(2)} ${(cy + r).toFixed(2)} m`,
    `${(cx + k).toFixed(2)} ${(cy + r).toFixed(2)} ${(cx + r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx + r).toFixed(2)} ${cy.toFixed(2)} c`,
    `${(cx + r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx + k).toFixed(2)} ${(cy - r).toFixed(2)} ${cx.toFixed(2)} ${(cy - r).toFixed(2)} c`,
    `${(cx - k).toFixed(2)} ${(cy - r).toFixed(2)} ${(cx - r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx - r).toFixed(2)} ${cy.toFixed(2)} c`,
    `${(cx - r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx - k).toFixed(2)} ${(cy + r).toFixed(2)} ${cx.toFixed(2)} ${(cy + r).toFixed(2)} c`,
    "f",
  ].join("\n");
}

function roundedRect(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): string {
  const rr = Math.min(r, w / 2, h / 2);
  const k = 0.5522847498 * rr;
  const x2 = x + w;
  const y2 = y + h;
  return [
    `${(x + rr).toFixed(2)} ${y.toFixed(2)} m`,
    `${(x2 - rr).toFixed(2)} ${y.toFixed(2)} l`,
    `${(x2 - rr + k).toFixed(2)} ${y.toFixed(2)} ${x2.toFixed(2)} ${(y + rr - k).toFixed(2)} ${x2.toFixed(2)} ${(y + rr).toFixed(2)} c`,
    `${x2.toFixed(2)} ${(y2 - rr).toFixed(2)} l`,
    `${x2.toFixed(2)} ${(y2 - rr + k).toFixed(2)} ${(x2 - rr + k).toFixed(2)} ${y2.toFixed(2)} ${(x2 - rr).toFixed(2)} ${y2.toFixed(2)} c`,
    `${(x + rr).toFixed(2)} ${y2.toFixed(2)} l`,
    `${(x + rr - k).toFixed(2)} ${y2.toFixed(2)} ${x.toFixed(2)} ${(y2 - rr + k).toFixed(2)} ${x.toFixed(2)} ${(y2 - rr).toFixed(2)} c`,
    `${x.toFixed(2)} ${(y + rr).toFixed(2)} l`,
    `${x.toFixed(2)} ${(y + rr - k).toFixed(2)} ${(x + rr - k).toFixed(2)} ${y.toFixed(2)} ${(x + rr).toFixed(2)} ${y.toFixed(2)} c`,
    "h",
  ].join("\n");
}

function hexGlyph(glyph: number): string {
  return glyph.toString(16).padStart(4, "0");
}

function drawRun(
  slot: FontSlot,
  text: string,
  x: number,
  y: number,
  size: number,
): string {
  let glyphs = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const glyph = slot.font.glyphId(code);
    slot.used.add(glyph);
    glyphs += hexGlyph(glyph);
  }
  return `BT /${slot.key} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td <${glyphs}> Tj ET`;
}

type TextRun = { slot: FontSlot; text: string };

function splitRuns(
  face: UiFonts["serif"],
  slots: Map<string, FontSlot>,
  text: string,
): TextRun[] {
  const runs: TextRun[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const font = pickFont(face, code);
    const slot = slots.get(font.name);
    if (!slot) throw new Error(`Police ${font.name} absente.`);
    const last = runs[runs.length - 1];
    if (last && last.slot === slot) last.text += char;
    else runs.push({ slot, text: char });
  }
  return runs;
}

function drawText(
  face: UiFonts["serif"],
  slots: Map<string, FontSlot>,
  text: string,
  x: number,
  y: number,
  size: number,
): string {
  const parts: string[] = [];
  let cursor = x;
  for (const run of splitRuns(face, slots, text)) {
    parts.push(drawRun(run.slot, run.text, cursor, y, size));
    cursor += textWidth(
      { latin: run.slot.font, latinExt: run.slot.font },
      run.text,
      size,
    );
  }
  return parts.join("\n");
}

function wrapText(
  face: UiFonts["serif"],
  text: string,
  size: number,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const chars = [...paragraph];
    let current = "";
    for (const char of chars) {
      const next = current + char;
      if (current !== "" && textWidth(face, next, size) > maxWidth) {
        lines.push(current);
        current = char === " " ? "" : char;
      } else {
        current = next;
      }
    }
    lines.push(current);
  }
  return lines.length > 0 ? lines : [""];
}

function glyphWidth(cell: FileCell): number {
  return cell.ch === " " ? SPACE_W : GLYPH_W;
}

function wrapGlyphs(cells: FileCell[], maxWidth: number): FileCell[][] {
  const rows: FileCell[][] = [];
  let row: FileCell[] = [];
  let width = 0;
  for (const cell of cells) {
    const next = glyphWidth(cell);
    if (row.length > 0 && width + next > maxWidth) {
      rows.push(row);
      row = [];
      width = 0;
    }
    row.push(cell);
    width += next;
  }
  if (row.length > 0 || rows.length === 0) rows.push(row);
  return rows;
}

function rowWidth(row: FileCell[]): number {
  return row.reduce((sum, cell) => sum + glyphWidth(cell), 0);
}

function drawGlyph(
  cell: FileCell,
  x: number,
  top: number,
  palette: Palette,
  fonts: UiFonts,
  slots: Map<string, FontSlot>,
): string {
  if (cell.ch === " ") return "";
  const parts: string[] = [];
  const on = new Set(cell.dots ?? []);
  const gridLeft = x + 5;
  const gridTop = top - 4;
  for (let index = 0; index < DOT_GRID.length; index += 1) {
    const dot = DOT_GRID[index];
    const col = index % 2;
    const row = Math.floor(index / 2);
    const cx = gridLeft + col * 7;
    const cy = gridTop - row * 5.2;
    if (on.has(dot)) {
      parts.push(paint(palette.accent));
      parts.push(circle(cx, cy, DOT));
    } else {
      parts.push(`0.6 w ${paint(palette.dot, true)}`);
      parts.push(circleStroke(cx, cy, DOT - 0.3));
    }
  }
  const label = cell.ch;
  const labelW = textWidth(fonts.serif, label, 11);
  parts.push(paint(palette.ink));
  parts.push(
    drawText(
      fonts.serif,
      slots,
      label,
      x + (GLYPH_W - labelW) / 2,
      top - GLYPH_H + 2,
      11,
    ),
  );
  return parts.join("\n");
}

function circleStroke(cx: number, cy: number, r: number): string {
  return circle(cx, cy, r).replace(/\nf$/, "\nS");
}

type LaidOut = {
  turn: ConversationTurn;
  label: string;
  bubbleW: number;
  bubbleH: number;
  lines: string[];
  glyphRows: FileCell[][];
};

function layoutTurn(turn: ConversationTurn, fonts: UiFonts): LaidOut {
  const label = [turn.caption.toLocaleUpperCase("fr-FR"), turn.time]
    .filter(Boolean)
    .join("  ");
  const innerMax = BUBBLE_MAX - PAD_X * 2;
  if (turn.side === "right" && turn.cells) {
    const glyphRows = wrapGlyphs(turn.cells, innerMax);
    const contentW = Math.max(0, ...glyphRows.map(rowWidth));
    return {
      turn,
      label,
      bubbleW: Math.min(BUBBLE_MAX, Math.max(36, contentW + PAD_X * 2)),
      bubbleH:
        PAD_Y * 2 +
        glyphRows.length * GLYPH_H +
        Math.max(0, glyphRows.length - 1) * GLYPH_ROW_GAP,
      lines: [],
      glyphRows,
    };
  }
  const lines = wrapText(fonts.serif, turn.text, TEXT_SIZE, innerMax);
  const contentW = Math.max(
    0,
    ...lines.map((line) => textWidth(fonts.serif, line, TEXT_SIZE)),
  );
  return {
    turn,
    label,
    bubbleW: Math.min(BUBBLE_MAX, Math.max(36, contentW + PAD_X * 2)),
    bubbleH: PAD_Y * 2 + lines.length * TEXT_LEADING,
    lines,
    glyphRows: [],
  };
}

function pageBackground(palette: Palette): string {
  return `${paint(palette.bg)}\n0 0 ${PAGE_W} ${PAGE_H} re f`;
}

function drawMessage(
  item: LaidOut,
  top: number,
  palette: Palette,
  fonts: UiFonts,
  slots: Map<string, FontSlot>,
): string {
  const parts: string[] = [];
  const right = item.turn.side === "right";
  const labelW = textWidth(fonts.sans, item.label, LABEL_SIZE);
  const labelX = right ? PAGE_W - MARGIN - labelW : MARGIN;
  parts.push(paint(palette.muted));
  parts.push(
    drawText(fonts.sans, slots, item.label, labelX, top - LABEL_SIZE, LABEL_SIZE),
  );
  const bubbleTop = top - LABEL_SIZE - 6;
  const bubbleBottom = bubbleTop - item.bubbleH;
  const bubbleX = right ? PAGE_W - MARGIN - item.bubbleW : MARGIN;
  parts.push(paint(right ? palette.bubbleRight : palette.surface));
  parts.push(roundedRect(bubbleX, bubbleBottom, item.bubbleW, item.bubbleH, RADIUS));
  parts.push("f");
  parts.push(`1 w ${paint(right ? palette.accent : palette.border, true)}`);
  parts.push(roundedRect(bubbleX, bubbleBottom, item.bubbleW, item.bubbleH, RADIUS));
  parts.push("S");

  if (item.turn.side === "right" && item.turn.cells) {
    item.glyphRows.forEach((row, rowIndex) => {
      let x = bubbleX + PAD_X;
      const rowTop =
        bubbleTop - PAD_Y - rowIndex * (GLYPH_H + GLYPH_ROW_GAP);
      for (const cell of row) {
        parts.push(drawGlyph(cell, x, rowTop, palette, fonts, slots));
        x += glyphWidth(cell);
      }
    });
  } else {
    item.lines.forEach((line, index) => {
      const baseline =
        bubbleTop - PAD_Y - TEXT_SIZE - index * TEXT_LEADING + 2;
      parts.push(paint(palette.ink));
      parts.push(
        drawText(
          fonts.serif,
          slots,
          line,
          bubbleX + PAD_X,
          baseline,
          TEXT_SIZE,
        ),
      );
    });
  }
  return parts.join("\n");
}

function messageHeight(item: LaidOut): number {
  return LABEL_SIZE + 6 + item.bubbleH + GAP;
}

function toUnicode(slot: FontSlot): string {
  const entries = [...slot.used]
    .filter((glyph) => glyph !== 0 && slot.font.unicodeByGlyph.has(glyph))
    .sort((a, b) => a - b);
  const lines = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    `${entries.length} beginbfchar`,
    ...entries.map((glyph) => {
      const code = slot.font.unicodeByGlyph.get(glyph) ?? 0;
      return `<${hexGlyph(glyph)}> <${code.toString(16).padStart(4, "0")}>`;
    }),
    "endbfchar",
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ];
  return lines.join("\n");
}

function widths(font: PdfFont): string {
  const values: string[] = [];
  const count = Math.max(
    1,
    ...[...font.unicodeByGlyph.keys()].map((glyph) => glyph + 1),
  );
  for (let glyph = 0; glyph < count; glyph += 1) {
    values.push(
      Math.round((font.advance(glyph) * 1000) / font.unitsPerEm).toString(),
    );
  }
  return `/W [0 [${values.join(" ")}]]`;
}

function assemblePdf(
  streams: string[],
  slots: FontSlot[],
): Blob {
  const objects: Uint8Array[] = [];
  const add = (body: string | Uint8Array) => {
    objects.push(typeof body === "string" ? ascii(body) : body);
    return objects.length;
  };

  const catalogId = add("<< /Type /Catalog /Pages 2 0 R >>");
  const pagesId = add("<< /Type /Pages /Kids [] /Count 0 >>");
  void catalogId;

  const pageIds: number[] = [];
  const contentIds: number[] = [];
  for (const stream of streams) {
    const content = ascii(stream);
    const contentId = add(
      concat([
        ascii(`<< /Length ${content.length} >>\nstream\n`),
        content,
        ascii("\nendstream"),
      ]),
    );
    contentIds.push(contentId);
    pageIds.push(0);
  }

  const fontIds = new Map<string, number>();
  for (const slot of slots) {
    const fileId = add(
      concat([
        ascii(
          `<< /Length ${slot.font.bytes.length} /Length1 ${slot.font.bytes.length} >>\nstream\n`,
        ),
        slot.font.bytes,
        ascii("\nendstream"),
      ]),
    );
    const scale = 1000 / slot.font.unitsPerEm;
    const bbox = slot.font.bbox.map((value) => Math.round(value * scale));
    const descriptorId = add(
      `<< /Type /FontDescriptor /FontName /${slot.font.name} /Flags 4 /FontBBox [${bbox.join(" ")}] /ItalicAngle 0 /Ascent ${Math.round(slot.font.ascent * scale)} /Descent ${Math.round(slot.font.descent * scale)} /CapHeight ${Math.round(slot.font.ascent * scale)} /StemV 80 /FontFile2 ${fileId} 0 R >>`,
    );
    const toUnicodeId = add(
      (() => {
        const cmap = ascii(toUnicode(slot));
        return concat([
          ascii(`<< /Length ${cmap.length} >>\nstream\n`),
          cmap,
          ascii("\nendstream"),
        ]);
      })(),
    );
    const cidId = add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${slot.font.name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 1000 ${widths(slot.font)} /CIDToGIDMap /Identity >>`,
    );
    const type0Id = add(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${slot.font.name} /Encoding /Identity-H /DescendantFonts [${cidId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`,
    );
    fontIds.set(slot.key, type0Id);
  }

  const fontDict = [...fontIds.entries()]
    .map(([key, id]) => `/${key} ${id} 0 R`)
    .join(" ");

  streams.forEach((_, index) => {
    const pageId = add(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Contents ${contentIds[index]} 0 R /Resources << /Font << ${fontDict} >> >> >>`,
    );
    pageIds[index] = pageId;
  });

  objects[pagesId - 1] = ascii(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
  );

  const chunks: Uint8Array[] = [ascii("%PDF-1.4\n")];
  const offsets = [0];
  let cursor = chunks[0].length;
  objects.forEach((body, index) => {
    offsets.push(cursor);
    const wrapped = concat([
      ascii(`${index + 1} 0 obj\n`),
      body,
      ascii("\nendobj\n"),
    ]);
    chunks.push(wrapped);
    cursor += wrapped.length;
  });
  const xref = cursor;
  let xrefText = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    xrefText += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  xrefText += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  chunks.push(ascii(xrefText));
  const pdf = concat(chunks);
  const copy = new Uint8Array(pdf.byteLength);
  copy.set(pdf);
  return new Blob([copy], { type: "application/pdf" });
}

/** PDF A4 : le panneau de conversation, même ordre, couleurs et polices. */
export async function conversationPdf(
  turns: ConversationTurn[],
  theme: PdfTheme,
): Promise<Blob> {
  const fonts = await loadUiFonts();
  const palette = PALETTES[theme];
  const slots = new Map<string, FontSlot>();
  const register = (font: PdfFont, key: string) => {
    slots.set(font.name, { key, font, used: new Set() });
  };
  register(fonts.serif.latin, "F1");
  register(fonts.serif.latinExt, "F2");
  register(fonts.sans.latin, "F3");
  register(fonts.sans.latinExt, "F4");

  const pages: string[] = [];
  let parts: string[] = [pageBackground(palette)];
  let y = PAGE_H - MARGIN;

  const flush = () => {
    pages.push(parts.join("\n"));
    parts = [pageBackground(palette)];
    y = PAGE_H - MARGIN;
  };

  if (turns.length === 0) {
    pages.push(pageBackground(palette));
  }

  for (const turn of turns) {
    const item = layoutTurn(turn, fonts);
    const height = messageHeight(item);
    if (y - height < MARGIN && parts.length > 1) flush();
    parts.push(drawMessage(item, y, palette, fonts, slots));
    y -= height;
  }
  if (parts.length > 1 || pages.length === 0) flush();

  return assemblePdf(pages, [...slots.values()]);
}

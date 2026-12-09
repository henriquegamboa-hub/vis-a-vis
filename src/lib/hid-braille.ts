/**
 * Braille HID, page d’usage 0x41 (USB HUT).
 *
 * La page envoie la fenêtre visible : un rapport de sortie, une cellule par
 * octet (bit 0 = point 1 … bit 7 = point 8). L’afficheur renvoie l’état des
 * touches dans un rapport d’entrée. Le curseur et le défilement restent dans
 * la page : un vrai afficheur ne les porte pas.
 *
 * Les usages Chrome sont empaquetés (page << 16 | id). Un usage nu (≤ 0xffff)
 * est lu comme la page braille. Les touches clavier (effacement, début, fin,
 * F1–F4) doivent donc être empaquetées sur la page 0x07.
 *
 * L’ordre des bits suit la collection en profondeur d’abord : les items du
 * parent, puis ceux des enfants, pour le même reportId. Un descripteur qui
 * ajoute des items au parent après une collection enfant se décale. Le
 * simulateur est plat, donc juste.
 */

export const BRAILLE_PAGE = 0x41;
export const SIM_VENDOR = 0x1209;
export const SIM_PRODUCT = 0x0001;

const KEYBOARD_PAGE = 0x07;

export interface HidReportItem {
  isArray?: boolean;
  isRange?: boolean;
  reportSize?: number;
  reportCount?: number;
  usages?: number[];
  usageMinimum?: number;
  usageMaximum?: number;
}

export interface HidReportInfo {
  reportId: number;
  items?: HidReportItem[];
}

export interface HidCollection {
  usagePage: number;
  usage?: number;
  children?: HidCollection[];
  inputReports?: HidReportInfo[];
  outputReports?: HidReportInfo[];
}

export interface HidDevice extends EventTarget {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName?: string;
  collections: HidCollection[];
  open(): Promise<void>;
  sendReport(reportId: number, data: Uint8Array): Promise<void>;
}

export interface HidDeviceFilter {
  usagePage?: number;
  usage?: number;
  vendorId?: number;
  productId?: number;
}

export interface HidManager extends EventTarget {
  getDevices(): Promise<HidDevice[]>;
  requestDevice(options?: {
    filters?: HidDeviceFilter[];
  }): Promise<HidDevice[]>;
}

export interface HidInputReportEvent extends Event {
  readonly device: HidDevice;
  readonly reportId: number;
  readonly data: DataView;
}

export interface BrailleLayout {
  cellCount: number;
  cellBits: 6 | 8;
  cellBit: number;
  outputReportId: number;
  outputBytes: number;
}

export interface DecodedInput {
  seen: {
    dots: boolean;
    space: boolean;
    panLeft: boolean;
    panRight: boolean;
    backspace: boolean;
    home: boolean;
    end: boolean;
    fn: boolean;
    routers: boolean;
  };
  dots: number;
  space: boolean;
  panLeft: boolean;
  panRight: boolean;
  backspace: boolean;
  home: boolean;
  end: boolean;
  /** 0, ou 1–4. La première touche enfoncée du rapport l’emporte. */
  fn: number;
  /** Index = rang parmi les usages 0x100 et 0x101 seulement. */
  routers: boolean[];
}

export interface HidHostHandlers {
  chord: (dots: number[]) => void;
  space: () => void;
  backspace: () => void;
  home: () => void;
  end: () => void;
  pan: (direction: -1 | 1) => void;
  route: (cell: number) => void;
  fn: (key: number) => void;
  resize: (cellCount: number) => void;
}

export interface HidHost {
  reset: () => void;
  /** Mémorise le nombre de cellules pour qu’un rapport ne semble pas un changement de taille. */
  sync: (device: HidDevice) => number;
  report: (device: HidDevice, reportId: number, view: DataView) => void;
  readonly cellCount: number;
}

export function webHid(): HidManager | null {
  const hid = (navigator as Navigator & { hid?: HidManager }).hid;
  return hid ?? null;
}

export function isSimulator(device: HidDevice): boolean {
  return device.vendorId === SIM_VENDOR && device.productId === SIM_PRODUCT;
}

export function isBrailleDevice(device: HidDevice): boolean {
  return walkBraille(device.collections ?? []);
}

export function pickBraille(devices: readonly HidDevice[]): HidDevice | null {
  const found = devices.filter((device) => isBrailleDevice(device));
  return found.find((device) => !isSimulator(device)) ?? found[0] ?? null;
}

export function maskFromDots(
  dots: Iterable<number> | null | undefined,
): number {
  if (!dots) return 0;
  let mask = 0;
  for (const dot of dots) {
    if (Number.isInteger(dot) && dot >= 1 && dot <= 8) mask |= 1 << (dot - 1);
  }
  return mask & 0xff;
}

export function dotsFromMask(mask: number): number[] {
  const dots: number[] = [];
  for (let dot = 1; dot <= 8; dot += 1) {
    if ((mask & (1 << (dot - 1))) !== 0) dots.push(dot);
  }
  return dots;
}

export function readLayout(device: HidDevice): BrailleLayout | null {
  const ids: number[] = [];
  const seen = new Set<number>();
  const gather = (collections: HidCollection[]) => {
    for (const collection of collections) {
      for (const report of collection.outputReports ?? []) {
        if (seen.has(report.reportId)) continue;
        seen.add(report.reportId);
        ids.push(report.reportId);
      }
      if (collection.children?.length) gather(collection.children);
    }
  };
  gather(device.collections ?? []);

  let best: BrailleLayout | null = null;
  for (const reportId of ids) {
    const layout = scanOutput(
      collectItems(device, reportId, "outputReports"),
      reportId,
    );
    if (layout && (!best || layout.cellCount > best.cellCount)) best = layout;
  }
  return best;
}

export function encodeOutput(
  layout: BrailleLayout,
  masks: readonly number[],
): Uint8Array {
  const bytes = new Uint8Array(Math.max(0, layout.outputBytes));
  const width = layout.cellBits;
  for (let i = 0; i < layout.cellCount; i += 1) {
    const mask = width === 6 ? (masks[i] ?? 0) & 0x3f : (masks[i] ?? 0) & 0xff;
    writeBits(bytes, layout.cellBit + i * width, width, mask);
  }
  return bytes;
}

export function decodeInput(
  device: HidDevice,
  reportId: number,
  view: DataView,
): DecodedInput | null {
  const { found, items } = collectReport(device, reportId, "inputReports");
  if (!found) return null;
  const part = emptyDecoded();
  let bit = 0;
  for (const item of items) {
    const size = positive(item.reportSize);
    const count = positive(item.reportCount);
    if (item.isArray) {
      bit += size * count;
      continue;
    }
    const values = usagesOf(item);
    for (let index = 0; index < count; index += 1) {
      const value = readBits(view, bit, size);
      bit += size;
      applyControl(part, values[index] ?? 0, value);
    }
  }
  return part;
}

/**
 * Les rapports d’entrée sont l’état absolu des touches.
 * Les points s’accumulent tant que l’ensemble grandit. Au premier retrait,
 * ou quand tout est relâché, l’accord part une fois. Les commandes partent
 * sur le front montant, pas dans l’accord.
 */
export function createHidHost(handlers: HidHostHandlers): HidHost {
  let prev = emptyButtons();
  let held = 0;
  let armed = true;
  let cells = -1;

  function resetGesture() {
    prev = emptyButtons();
    held = 0;
    armed = true;
  }

  return {
    get cellCount() {
      return cells;
    },
    reset() {
      resetGesture();
      cells = -1;
    },
    sync(device) {
      cells = readLayout(device)?.cellCount ?? 0;
      return cells;
    },
    report(device, reportId, view) {
      const count = readLayout(device)?.cellCount ?? 0;
      if (count !== cells) {
        resetGesture();
        cells = count;
        if (count > 0) handlers.resize(count);
      }
      const part = decodeInput(device, reportId, view);
      if (!part) return;
      const next = mergeButtons(prev, part);
      if (part.seen.space && next.space && !prev.space) handlers.space();
      if (part.seen.backspace && next.backspace && !prev.backspace)
        handlers.backspace();
      if (part.seen.home && next.home && !prev.home) handlers.home();
      if (part.seen.end && next.end && !prev.end) handlers.end();
      if (part.seen.panLeft && next.panLeft && !prev.panLeft) handlers.pan(-1);
      if (part.seen.panRight && next.panRight && !prev.panRight)
        handlers.pan(1);
      if (part.seen.routers) {
        const total = Math.max(next.routers.length, prev.routers.length);
        for (let index = 0; index < total; index += 1) {
          if (next.routers[index] && !prev.routers[index])
            handlers.route(index);
        }
      }
      if (part.seen.fn && next.fn !== prev.fn && next.fn !== 0)
        handlers.fn(next.fn);
      if (part.seen.dots) {
        if (!armed) {
          if (next.dots === 0) armed = true;
        } else if (next.dots === 0) {
          if (held !== 0) handlers.chord(dotsFromMask(held));
          held = 0;
        } else {
          const before = held;
          held |= next.dots;
          const shrank = before !== 0 && (next.dots & before) !== before;
          if (shrank) {
            handlers.chord(dotsFromMask(held));
            armed = false;
            held = 0;
          }
        }
      }
      prev = next;
    },
  };
}

function walkBraille(collections: HidCollection[]): boolean {
  for (const collection of collections) {
    if (collection.usagePage === BRAILLE_PAGE) return true;
    if (collection.children?.length && walkBraille(collection.children))
      return true;
  }
  return false;
}

function positive(value: number | undefined): number {
  return value != null && value > 0 ? value : 0;
}

function usageParts(value: number): { page: number; id: number } {
  if (value > 0xffff)
    return { page: (value >>> 16) & 0xffff, id: value & 0xffff };
  return { page: BRAILLE_PAGE, id: value & 0xffff };
}

function isCellUsage(value: number): boolean {
  const usage = usageParts(value);
  return (
    usage.page === BRAILLE_PAGE && (usage.id === 0x03 || usage.id === 0x04)
  );
}

function usagesOf(item: HidReportItem): number[] {
  const count = positive(item.reportCount);
  const values: number[] = [];
  if (item.isRange) {
    const start = item.usageMinimum ?? 0;
    const page = start > 0xffff ? (start >>> 16) & 0xffff : BRAILLE_PAGE;
    let id = start > 0xffff ? start & 0xffff : start;
    for (let index = 0; index < count; index += 1) {
      values.push((page << 16) | (id & 0xffff));
      id += 1;
    }
    return values;
  }
  const list = item.usages ?? [];
  if (list.length === 0) return Array.from({ length: count }, () => 0);
  for (let index = 0; index < count; index += 1) {
    values.push(list[Math.min(index, list.length - 1)] ?? 0);
  }
  return values;
}

function collectReport(
  device: HidDevice,
  reportId: number,
  kind: "inputReports" | "outputReports",
): { found: boolean; items: HidReportItem[] } {
  const items: HidReportItem[] = [];
  let found = false;
  const visit = (collections: HidCollection[]) => {
    for (const collection of collections) {
      for (const report of collection[kind] ?? []) {
        if (report.reportId !== reportId) continue;
        found = true;
        items.push(...(report.items ?? []));
      }
      if (collection.children?.length) visit(collection.children);
    }
  };
  visit(device.collections ?? []);
  return { found, items };
}

function collectItems(
  device: HidDevice,
  reportId: number,
  kind: "inputReports" | "outputReports",
): HidReportItem[] {
  return collectReport(device, reportId, kind).items;
}

function scanOutput(
  items: HidReportItem[],
  reportId: number,
): BrailleLayout | null {
  let bit = 0;
  let bestCount = 0;
  let bestBits: 6 | 8 = 8;
  let bestStart = 0;
  let runCount = 0;
  let runBits: 6 | 8 = 8;
  let runStart = 0;

  const flush = () => {
    if (runCount > bestCount) {
      bestCount = runCount;
      bestBits = runBits;
      bestStart = runStart;
    }
    runCount = 0;
  };

  for (const item of items) {
    const size = positive(item.reportSize);
    const count = positive(item.reportCount);
    const width: 6 | 8 | 0 = size === 8 || size === 6 ? size : 0;
    const values = usagesOf(item);
    const cells =
      !item.isArray &&
      width !== 0 &&
      count > 0 &&
      values.length === count &&
      values.every((value) => isCellUsage(value));
    if (cells && (runCount === 0 || width === runBits)) {
      if (runCount === 0) {
        runStart = bit;
        runBits = width;
      }
      runCount += count;
    } else {
      flush();
      if (cells) {
        runStart = bit;
        runBits = width;
        runCount = count;
      }
    }
    bit += size * count;
  }
  flush();
  if (bestCount <= 0) return null;
  return {
    cellCount: bestCount,
    cellBits: bestBits,
    cellBit: bestStart,
    outputReportId: reportId,
    outputBytes: Math.ceil(bit / 8),
  };
}

function readBits(view: DataView, bit: number, size: number): number {
  let value = 0;
  for (let index = 0; index < size; index += 1) {
    const pos = bit + index;
    const byteIndex = pos >> 3;
    if (byteIndex >= view.byteLength) continue;
    if ((view.getUint8(byteIndex) & (1 << (pos & 7))) !== 0)
      value |= 1 << index;
  }
  return value;
}

function writeBits(
  bytes: Uint8Array,
  bit: number,
  size: number,
  value: number,
): void {
  for (let index = 0; index < size; index += 1) {
    if (((value >>> index) & 1) === 0) continue;
    const pos = bit + index;
    const byteIndex = pos >> 3;
    if (byteIndex >= bytes.length) continue;
    bytes[byteIndex] |= 1 << (pos & 7);
  }
}

interface Buttons {
  dots: number;
  space: boolean;
  panLeft: boolean;
  panRight: boolean;
  backspace: boolean;
  home: boolean;
  end: boolean;
  fn: number;
  routers: boolean[];
}

function emptyButtons(): Buttons {
  return {
    dots: 0,
    space: false,
    panLeft: false,
    panRight: false,
    backspace: false,
    home: false,
    end: false,
    fn: 0,
    routers: [],
  };
}

function emptyDecoded(): DecodedInput {
  return { seen: emptySeen(), ...emptyButtons() };
}

function emptySeen(): DecodedInput["seen"] {
  return {
    dots: false,
    space: false,
    panLeft: false,
    panRight: false,
    backspace: false,
    home: false,
    end: false,
    fn: false,
    routers: false,
  };
}

function applyControl(part: DecodedInput, packed: number, value: number) {
  if (packed === 0) return;
  const usage = usageParts(packed);
  const down = value !== 0;
  if (usage.page === BRAILLE_PAGE) {
    if (usage.id >= 0x201 && usage.id <= 0x208) {
      part.seen.dots = true;
      if (down) part.dots |= 1 << (usage.id - 0x201);
      return;
    }
    if (usage.id === 0x209 || usage.id === 0x20a || usage.id === 0x20b) {
      part.seen.space = true;
      if (down) part.space = true;
      return;
    }
    if (usage.id === 0x21a) {
      part.seen.panLeft = true;
      part.panLeft = down;
      return;
    }
    if (usage.id === 0x21b) {
      part.seen.panRight = true;
      part.panRight = down;
      return;
    }
    if (usage.id === 0x100 || usage.id === 0x101) {
      part.seen.routers = true;
      part.routers.push(down);
      return;
    }
  }
  if (usage.page === KEYBOARD_PAGE) {
    if (usage.id === 0x2a) {
      part.seen.backspace = true;
      part.backspace = down;
      return;
    }
    if (usage.id === 0x4a) {
      part.seen.home = true;
      part.home = down;
      return;
    }
    if (usage.id === 0x4d) {
      part.seen.end = true;
      part.end = down;
      return;
    }
    if (usage.id >= 0x3a && usage.id <= 0x3d) {
      part.seen.fn = true;
      if (down && part.fn === 0) part.fn = usage.id - 0x3a + 1;
    }
  }
}

function mergeButtons(prev: Buttons, part: DecodedInput): Buttons {
  return {
    dots: part.seen.dots ? part.dots : prev.dots,
    space: part.seen.space ? part.space : prev.space,
    panLeft: part.seen.panLeft ? part.panLeft : prev.panLeft,
    panRight: part.seen.panRight ? part.panRight : prev.panRight,
    backspace: part.seen.backspace ? part.backspace : prev.backspace,
    home: part.seen.home ? part.home : prev.home,
    end: part.seen.end ? part.end : prev.end,
    fn: part.seen.fn ? part.fn : prev.fn,
    routers: part.seen.routers ? part.routers.slice() : prev.routers.slice(),
  };
}

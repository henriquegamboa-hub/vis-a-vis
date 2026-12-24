export type FileCell = {
  ch: string;
  dots: number[] | null;
};

export type ConversationTurn = {
  side: "left" | "right";
  caption: string;
  time: string | null;
  text: string;
  cells: FileCell[] | null;
};

export function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

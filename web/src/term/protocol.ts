export type ResizeMode = "normal" | "active" | "if-owner";

export function encodeResize(cols: number, rows: number, mode: ResizeMode): string {
  return JSON.stringify({
    type: "resize",
    cols,
    rows,
    active: mode === "active",
    ifOwner: mode === "if-owner" || undefined,
  });
}

export function parseServerText(data: string): { type: string } | null {
  try {
    const v = JSON.parse(data);
    return v && typeof v.type === "string" ? v : null;
  } catch {
    return null;
  }
}

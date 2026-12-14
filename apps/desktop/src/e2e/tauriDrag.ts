// Dragging files out needs the native window; in the browser it reports why.
export async function startDrag(): Promise<void> {
  throw new Error("drag is native only");
}

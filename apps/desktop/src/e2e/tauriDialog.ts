import { e2e } from "./tauriCore";

// The native open dialog: returns whatever the test set beforehand.
export async function open(): Promise<string | null> {
  const result = e2e.dialogResult;
  e2e.dialogResult = null;
  return result;
}

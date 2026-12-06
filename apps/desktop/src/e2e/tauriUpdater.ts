export interface Update {
  version: string;
  downloadAndInstall: () => Promise<void>;
}

export function check(): Promise<Update | null> {
  const mode = window.__movoE2E?.updateMode;
  if (mode === "object") return Promise.reject({ code: "signature" });
  if (mode === "unsigned") return Promise.reject(new Error("minisign signature mismatch"));
  return Promise.resolve(null);
}

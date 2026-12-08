export interface Update {
  version: string;
  downloadAndInstall: () => Promise<void>;
}

export function check(): Promise<Update | null> {
  return Promise.resolve(null);
}

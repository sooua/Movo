import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Fixed port so Tauri's devUrl matches. Ignore src-tauri for HMR.
// `--mode e2e` swaps the Tauri IPC modules for an in-memory store so the real
// overlay can be driven in a browser. Production `vite build` does not.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  clearScreen: false,
  resolve:
    mode === "e2e"
      ? {
          alias: [
            { find: "@tauri-apps/api/core", replacement: path.resolve(__dirname, "src/e2e/tauriCore.ts") },
            { find: "@tauri-apps/api/event", replacement: path.resolve(__dirname, "src/e2e/tauriEvent.ts") },
            { find: "@tauri-apps/api/app", replacement: path.resolve(__dirname, "src/e2e/tauriApp.ts") },
            { find: "@tauri-apps/plugin-updater", replacement: path.resolve(__dirname, "src/e2e/tauriUpdater.ts") },
            { find: "@tauri-apps/plugin-process", replacement: path.resolve(__dirname, "src/e2e/tauriProcess.ts") },
            { find: "@crabnebula/tauri-plugin-drag", replacement: path.resolve(__dirname, "src/e2e/tauriDrag.ts") },
            { find: "@tauri-apps/plugin-dialog", replacement: path.resolve(__dirname, "src/e2e/tauriDialog.ts") },
          ],
        }
      : undefined,
  server: {
    port: 15420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
}));

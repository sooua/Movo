import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Fixed port so Tauri's devUrl matches. Ignore src-tauri for HMR.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
});

import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:15420",
    locale: "zh-CN",
    viewport: { width: 1040, height: 860 },
    channel: "chrome",
    launchOptions: {
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
  },
  webServer: {
    command: "pnpm dev:e2e",
    url: "http://127.0.0.1:15420",
    reuseExistingServer: true,
    timeout: 30_000,
  },
});

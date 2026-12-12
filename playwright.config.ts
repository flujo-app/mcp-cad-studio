import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./browser-tests",
  testMatch: "*.e2e.ts",
  workers: 1,
  timeout: 30000,
  reporter: "list",
  use: {
    headless: true,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: ["--enable-unsafe-swiftshader"],
    },
  },
  webServer: {
    command: "node dist/cli.js --transport http --port 33109 --no-persist",
    url: "http://127.0.0.1:33109/health",
    reuseExistingServer: false,
    env: { CAD_MCP_TOKEN: "browser-cad-operator-token-000000000000000000000" },
  },
});

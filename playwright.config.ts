import { defineConfig } from "@playwright/test";
const mode = process.env.DERP_MODE === "dev" ? "dev" : "preview";
const port = mode === "dev" ? 5173 : 4173;
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 180000,
  expect: { timeout: 10000 },
  reporter: [["list"], ["json", { outputFile: `artifacts/e2e-${mode}.json` }]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1440, height: 1000 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        launchOptions: {
          args:
            process.env.DERP_CHROMIUM_GPU === "1"
              ? [
                  "--use-angle=gles",
                  "--use-gl=angle",
                  "--enable-gpu",
                  "--ignore-gpu-blocklist",
                ]
              : [],
        },
      },
    },
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: `bun run ${mode}`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 30000,
  },
});

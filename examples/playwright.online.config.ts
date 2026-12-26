import { defineConfig, devices } from "@playwright/test";

// The online end to end (.github/workflows/online-e2e.yml): the notes example on a deployed Rootstock (ROOTSTOCK_URL,
// prepared by online/setup.mjs), its front end loaded from a public Graft runtime origin (GRAFT_RUNTIME_ORIGIN,
// default https://{app}.graftrun.top), and the example host page on localhost in between, signing tokens with the
// tenant's key. e2e/notes.spec.ts runs as it does locally, in Chromium, Firefox and WebKit; online/ adds the platform
// checks from Node.
const page = 8796;

export default defineConfig({
  testDir: ".",
  testMatch: ["e2e/notes.spec.ts", "online/*.spec.ts"],
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { baseURL: "http://localhost:" + page, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: "node server.mjs",
    url: "http://localhost:" + page + "/config.json",
    env: {
      PORT: String(page),
      ROOTSTOCK_URL: process.env.ROOTSTOCK_URL ?? "",
      ROOTSTOCK_ONLINE_STATE: process.env.ROOTSTOCK_ONLINE_STATE ?? "",
      GRAFT_RUNTIME_ORIGIN: process.env.GRAFT_RUNTIME_ORIGIN || "https://{app}.graftrun.top",
    },
    reuseExistingServer: false,
  },
});

import { defineConfig, devices } from "@playwright/test";

// The examples end to end: rootstock dev runs the notes backend (a fresh data directory each run), server.mjs serves
// the host page and the Graft runtime origin, and Chromium drives the page. Ports differ from the defaults so that
// a running rootstock dev does not get in the way.
const gateway = 8797;
const localHost = 8798;
const page = 8799;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { baseURL: "http://localhost:" + page, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node e2e/fresh.mjs .rootstock/e2e && rootstock dev notes --data .rootstock/e2e --port " + gateway + " --host-port " + localHost,
      // 200 once the app is deployed and granted; 404 before.
      url: "http://localhost:" + localHost + "/apps/com.example.notes/notes",
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: "pipe",
    },
    {
      command: "node server.mjs",
      url: "http://localhost:" + page + "/config.json",
      env: { PORT: String(page), ROOTSTOCK_URL: "http://localhost:" + gateway, ROOTSTOCK_DEV_HOST: "http://localhost:" + localHost + "/token" },
      reuseExistingServer: false,
    },
  ],
});

import { defineConfig } from "@playwright/test";

const executablePath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"];

export default defineConfig({
  testDir: ".",
  globalSetup: "./global-setup.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env["CI"] === "true" ? [["dot"], ["github"]] : "list",
  use: {
    ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
    viewport: { width: 1280, height: 800 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  // Every spec shares one server. pibot.spec walks first-run setup, so it must meet a server with no
  // owner yet; other specs sign in, or set up when they happen to run alone.
  projects: [
    { name: "first-run", testMatch: /pibot\.spec\.ts$/ },
    { name: "app", testIgnore: /pibot\.spec\.ts$/, dependencies: ["first-run"] },
  ],
});

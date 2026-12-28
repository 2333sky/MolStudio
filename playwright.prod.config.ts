import { defineConfig, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Same browser resolution policy as playwright.config.ts: prefer an explicit
 * E2E_CHROMIUM_PATH, otherwise use Playwright's bundled Chromium when present.
 */
function chromiumExecutable(): string | undefined {
  if (process.env.E2E_CHROMIUM_PATH) return process.env.E2E_CHROMIUM_PATH;
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return undefined;
  } catch {
    // Fall through to the cache scan.
  }
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    const candidates = fs
      .readdirSync(cache)
      .filter((entry) => entry.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const entry of candidates) {
      const candidate = path.join(cache, entry, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // No cache directory: let Playwright report its own missing-browser error.
  }
  return undefined;
}

const executablePath = chromiumExecutable();
// Derive from E2E_PROD_PORT, or E2E_PORT + 1 when running alongside a dev port,
// or a dedicated default that does not collide with dev (5200) / preview (4173).
const port = Number(
  process.env.E2E_PROD_PORT ?? (process.env.E2E_PORT ? Number(process.env.E2E_PORT) + 1 : 5421),
);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e-prod',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  // Keep production artifacts separate so a prod run never wipes test-results/
  // evidence (e.g. browser-junit.xml) produced by the dev browser suite in CI.
  outputDir: 'test-results/prod',
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    headless: true,
    acceptDownloads: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    launchOptions: {
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        // GitHub-hosted Linux runners have no physical GPU.
        ...(process.env.CI ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []),
      ],
      ...(executablePath ? { executablePath } : {}),
    },
  },
  webServer: {
    command: `npm run preview -- --port ${port} --strictPort --base=/`,
    url: baseURL,
    // Always serve the freshly built dist/ with a fresh preview process.
    reuseExistingServer: false,
    timeout: 120_000,
  },
});

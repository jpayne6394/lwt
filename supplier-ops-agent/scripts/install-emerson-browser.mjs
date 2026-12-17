// Keep Render's browser in the same release as its matching Playwright driver.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

if (process.env.RENDER === "true") {
  process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
  const require = createRequire(import.meta.url);
  execFileSync(process.execPath, [join(dirname(require.resolve("playwright/package.json")), "cli.js"), "install", "chromium", "--no-shell"], { stdio: "inherit" });
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<label>Email <input name="email"></label>');
    const field = page.getByLabel("Email");
    await field.fill("local-browser-check");
    if (await field.inputValue() !== "local-browser-check") throw new Error("Browser form self-test failed");
    console.info("Emerson browser form self-test passed", browser.version());
  } finally {
    await browser.close();
  }
}

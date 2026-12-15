import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("web startup keeps the HTTP worker and browser warmup without scheduling inventory", async () => {
  const entry = await readFile("src/index.ts", "utf8");
  assert.match(entry, /startServer\(runtime\.serverContext/);
  assert.match(entry, /startSupplierBrowserPrewarm\(\)/);
  assert.doesNotMatch(entry, /startWeeklyScheduler|runNow\(|setInterval\(/);
});

test("the old inventory cron exits without starting a runtime", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "src/intelligence-worker.ts", "inventory"], {
    env: { DATABASE_URL: "invalid-for-this-test", NODE_ENV: "test" }, encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Scheduled inventory analysis paused/);
  assert.doesNotMatch(result.stdout, /run complete/);
});

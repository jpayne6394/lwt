import assert from "node:assert/strict";
import test from "node:test";
import type { Browser } from "playwright";
import { browserbaseOperatorView, launchBrowserbaseAttended } from "../src/suppliers/browserbase-attended.ts";

const projectId = "9c68713d-6000-40c9-9d5e-246811114000";
const contextId = "9c68713d-6000-40c9-9d5e-246811114001";
const sessionId = "9c68713d-6000-40c9-9d5e-246811114002";
const endpoint = "wss://connect.browserbase.com/?sessionId=fixture";
const env = { BROWSERBASE_API_KEY: "k".repeat(32), BROWSERBASE_PROJECT_ID: projectId,
  LWT_EMERSON_BROWSERBASE_FREE_APPROVED: "1", LWT_EMERSON_BROWSERBASE_CONTEXT_ID: contextId };

function fixture(overrides: { usage?: unknown; active?: boolean; endpoint?: string; connectionFails?: boolean } = {}) {
  const mutations: Array<{ path: string; body: unknown }> = [];
  let attempts = 0, disconnects = 0, reads = 0;
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.browserbase.com");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("x-bb-api-key"), env.BROWSERBASE_API_KEY);
    if (options?.method === "POST") {
      mutations.push({ path: url.pathname, body: JSON.parse(String(options.body)) });
      if (url.pathname === "/v1/sessions") return Response.json({
        projectId, id: sessionId, connectUrl: overrides.endpoint ?? endpoint,
      }, { status: 201 });
      assert.equal(url.pathname, "/v1/sessions/" + sessionId);
      return Response.json({ id: sessionId });
    }
    reads++;
    if (url.pathname === "/v1/sessions/" + sessionId + "/debug") {
      assert.equal(url.searchParams.get("expiresIn"), "480");
      return Response.json({ debuggerFullscreenUrl: "https://www.browserbase.com/browser-wide",
        pages: [{ debuggerFullscreenUrl: "https://www.browserbase.com/operator-tab?access=fixture" }] });
    }
    if (url.pathname === `/v1/projects/${projectId}/usage`) return Response.json(overrides.usage ?? { browserMinutes: 9, proxyBytes: 0 });
    assert.equal(url.pathname, "/v1/sessions");
    const status = url.searchParams.get("status");
    assert.ok(status === "PENDING" || status === "RUNNING");
    return Response.json(status === "RUNNING" && overrides.active ? [{ id: sessionId }] : []);
  };
  return { mutations, observed: () => ({ reads, attempts, disconnects }), request, connect: async (connectUrl: string) => {
    attempts++;
    assert.equal(connectUrl, endpoint);
    if (overrides.connectionFails) throw new Error("private endpoint");
    return { close: async () => { disconnects++; } } as unknown as Browser;
  } };
}

test("no Browserbase session opens without explicit free approval, verified usage and an idle project", async () => {
  for (const [options, configuration, failure] of [
    [{}, { ...env, LWT_EMERSON_BROWSERBASE_FREE_APPROVED: undefined }, "browserbase_setup_required"],
    [{ usage: { browserMinutes: 50 } }, env, "browserbase_quota_exhausted"],
    [{ usage: { proxyBytes: 0 } }, env, "browserbase_quota_unavailable"],
    [{ active: true }, env, "browserbase_busy"],
  ] as const) {
    const client = fixture(options);
    await assert.rejects(launchBrowserbaseAttended({ env: configuration, ...client }), { message: failure });
    assert.equal(client.observed().attempts, 0);
    assert.deepEqual(client.mutations, []);
  }
});

test("the free review creates one private bounded browser and releases it once", async () => {
  const client = fixture();
  const browser = await launchBrowserbaseAttended({ env, ...client });
  assert.deepEqual(client.mutations, [{ path: "/v1/sessions", body: {
    projectId, timeout: 600, keepAlive: false, proxies: false,
    browserSettings: { size: "regular", solveCaptchas: false, advancedStealth: false, verified: false,
      recordSession: false, logSession: false, context: { id: contextId, persist: true } },
  } }]);
  assert.equal(await browserbaseOperatorView(browser), "https://www.browserbase.com/operator-tab?access=fixture&navbar=false");
  await Promise.all([browser.close(), browser.close()]);
  assert.deepEqual(client.mutations[1], { path: "/v1/sessions/" + sessionId, body: { projectId, status: "REQUEST_RELEASE" } });
  assert.equal(client.mutations.length, 2);
  assert.deepEqual(client.observed(), { reads: 4, attempts: 1, disconnects: 1 });
});

test("provider startup failure releases the reserved session and refuses untrusted endpoints", async () => {
  for (const options of [{ connectionFails: true }, { endpoint: "wss://browserbase.com.example.test/?secret=private" }]) {
    const client = fixture(options);
    await assert.rejects(launchBrowserbaseAttended({ env, ...client }), { message: "browserbase_unavailable" });
    assert.equal(client.mutations.length, 2);
    assert.equal(client.mutations[1].path, "/v1/sessions/" + sessionId);
    assert.equal(client.observed().attempts, options.endpoint ? 0 : 1);
  }
});

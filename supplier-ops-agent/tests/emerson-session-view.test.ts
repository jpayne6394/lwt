import test from "node:test";
import assert from "node:assert/strict";
import { classifySignInNotice, observeHeldSignIn, type SignInObservation } from "../src/suppliers/emerson-session-view.ts";
import type { Page } from "playwright";

test("the held page publishes only known notice types and reports closure", async () => {
  const events: SignInObservation[] = [];
  const page = {url:()=>"https://emersonecologics.com/login", isClosed:()=>false,
    locator:()=>({allInnerTexts:async()=>["private@email.test: reCAPTCHA verification failed"]})} as unknown as Page;
  await observeHeldSignIn(page, event => events.push(event), "verification_unspecified", 0);
  assert.deepEqual(events.map(event=>[event.notice,event.open]), [["security_check_failed",false]]);
  assert.doesNotMatch(JSON.stringify(events), /private@email|reCAPTCHA/);
  assert.equal(classifySignInNotice("Enter your one-time code"), "code_requested");
  assert.equal(classifySignInNotice("Too many attempts"), "too_many_attempts");
  assert.equal(classifySignInNotice("This site uses reCAPTCHA"), undefined);
  await observeHeldSignIn({...page,url:()=>"https://other.example"} as Page, ()=>assert.fail("foreign page"), "verification_unspecified", 0);
});

test("an explicit rejection closes the job immediately, even if a stale code field is still visible", async () => {
  const page = { url: () => "https://emersonecologics.com/login", isClosed: () => false,
    locator: () => assert.fail("no further page reads after rejection") } as unknown as Page;
  for (const notice of ["account_locked", "too_many_attempts", "security_check_failed", "access_denied"] as const) {
    const events: SignInObservation[] = [];
    assert.equal(await observeHeldSignIn(page, event => events.push(event), notice, 120_000, 4_000,
      async () => assert.fail("no account inspection after rejection")), false);
    assert.deepEqual(events.map(event => [event.notice, event.open]), [[notice, false]]);
  }
});

test("a pending code prompt stays open until the supplier changes it to a rejection", async () => {
  const alerts = ["Enter your verification code", "Security check expired"];
  const page = { url: () => "https://emersonecologics.com/login", isClosed: () => false,
    locator: () => ({ allInnerTexts: async () => [alerts.shift() ?? assert.fail("polled after rejection")] }) } as unknown as Page;
  const events: SignInObservation[] = [];
  await observeHeldSignIn(page, event => events.push(event), "code_requested", 1000, 1);
  assert.deepEqual(events.map(event => [event.notice, event.open]), [["code_requested", true], ["security_check_failed", false]]);
});

test("a held verification never resumes on cleared text alone, a refusal, or a different origin", async () => {
  let origin = "https://emersonecologics.com", alert = "";
  const page = {url: () => origin + "/account", isClosed: () => false,
    locator: () => ({allInnerTexts: async () => [alert]})} as unknown as Page;
  assert.equal(await observeHeldSignIn(page, () => {}, "code_requested", 0, 1, async () => false), false);
  for (alert of ["Enter your verification code", "Security check failed", "Access denied"]) {
    let reads = 0;
    assert.equal(await observeHeldSignIn(page, () => {}, "code_requested", 0, 1, async () => { reads++; return true; }), false);
    assert.equal(reads, 0);
  }
  alert = "";
  assert.equal(await observeHeldSignIn(page, () => {}, "code_requested", 25, 1,
    async () => { origin = "https://other.example"; return true; }), false);
});

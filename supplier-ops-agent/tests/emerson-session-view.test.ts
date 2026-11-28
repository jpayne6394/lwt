import test from "node:test";
import assert from "node:assert/strict";
import { classifySignInNotice, observeHeldSignIn, type SignInObservation } from "../src/suppliers/emerson-session-view.ts";
import type { Page } from "playwright";

test("the held page publishes only known notice types and reports closure", async () => {
  const events: SignInObservation[] = [];
  const page = {url:()=>"https://emersonecologics.com/login", isClosed:()=>false,
    locator:()=>({allInnerTexts:async()=>["private@email.test: reCAPTCHA verification failed"]})} as unknown as Page;
  await observeHeldSignIn(page, event => events.push(event), "verification_unspecified", 0);
  assert.deepEqual(events.map(event=>[event.notice,event.open]), [["security_check_failed",true],["security_check_failed",false]]);
  assert.doesNotMatch(JSON.stringify(events), /private@email|reCAPTCHA/);
  assert.equal(classifySignInNotice("Enter your one-time code"), "code_requested");
  assert.equal(classifySignInNotice("Too many attempts"), "too_many_attempts");
  assert.equal(classifySignInNotice("This site uses reCAPTCHA"), undefined);
  await observeHeldSignIn({...page,url:()=>"https://other.example"} as Page, ()=>assert.fail("foreign page"), "verification_unspecified", 0);
});

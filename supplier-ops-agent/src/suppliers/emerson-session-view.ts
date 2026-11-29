import type { Page } from "playwright";

export type SessionNotice = "code_requested" | "too_many_attempts" | "access_denied" | "security_check_failed"
  | "human_check" | "account_locked" | "verification_unspecified";
export type SignInObservation = { notice: SessionNotice; observedAt: string; expiresAt: string; open: boolean };
export type ObserveSignIn = (event: SignInObservation) => void;
export type SavedEmersonSessionStatus = "account_verified" | "saved_session_missing" | "saved_session_expired"
  | "saved_session_unconfirmed" | "challenge_required" | "mfa_required" | "unavailable";

const rejectedSignIn = new Set<SessionNotice>(["security_check_failed", "account_locked", "too_many_attempts", "access_denied"]);

export function classifySignInNotice(text: string): SessionNotice | undefined {
  if (/too many (?:failed )?(?:requests|attempts|login|sign.in)|rate limit(?:ed| exceeded)/i.test(text)) return "too_many_attempts";
  if (/access (?:has been )?(?:denied|blocked)/i.test(text)) return "access_denied";
  if (/(?:account|sign.in) (?:is |has been |was )?(?:temporarily )?(?:locked|suspended|disabled)/i.test(text)) return "account_locked";
  if (/(?:captcha|security check|human verification).{0,55}(?:fail|unsuccessful|expired|invalid|error)|(?:unable|failed) to verify (?:that )?you/i.test(text)) return "security_check_failed";
  if (/verify (?:that )?you are human|complete (?:the )?captcha|captcha (?:challenge|required)|not a robot|unusual traffic/i.test(text)) return "human_check";
  if (/\b(?:verification code|authenticator code|one.time (?:code|passcode)|two.factor authentication)\b/i.test(text)) return "code_requested";
}

// Observe the same top-level page. There is deliberately no input, navigation or retry channel.
export async function observeHeldSignIn(page: Page, publish: ObserveSignIn, initial: SessionNotice,
  durationMs = 120_000, intervalMs = 4_000, verifyAccount?: () => Promise<boolean>): Promise<boolean> {
  const end = Date.now() + durationMs;
  const expiresAt = new Date(end).toISOString();
  let notice = initial;
  let observedAt = new Date().toISOString();
  const permitted = () => {
    try { return !page.isClosed() && ["https://emersonecologics.com", "https://www.emersonecologics.com"].includes(new URL(page.url()).origin); }
    catch { return false; }
  };
  if (!permitted()) return false;
  try {
    if (rejectedSignIn.has(notice)) return false;
    do {
      const alerts = page.locator('[role="alert"]:visible, [aria-live="assertive"]:visible, [role="dialog"]:visible');
      const content = await alerts.allInnerTexts().catch(() => undefined);
      if (!permitted()) break;
      const current = content && classifySignInNotice(content.join(" ").slice(0, 8192));
      if (current) { notice = current; observedAt = new Date().toISOString(); }
      if (rejectedSignIn.has(notice)) break;
      publish({ notice, observedAt, expiresAt, open: true });
      if (verifyAccount) {
        if (notice !== "code_requested") return false;
        if (content && !current && await verifyAccount() && permitted() && Date.now() <= end) return true;
      }
      const remaining = end - Date.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining)));
    } while (permitted() && Date.now() < end);
  } finally {
    publish({ notice, observedAt, expiresAt, open: false });
  }
  return false;
}

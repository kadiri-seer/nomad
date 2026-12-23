/**
 * How a sign-in with a broker or exchange ended, as the account page says it. Callbacks send only one of these codes
 * back to the page, never text from the address bar or from the other service, so nobody can make Nomad's page say
 * something it didn't write.
 */
export const SIGN_IN_CODES = ["off", "denied", "incomplete", "browser", "expired", "failed"] as const;
export type SignInCode = (typeof SIGN_IN_CODES)[number];

export function signInNote(service: string, code: string | null): string {
  switch (code as SignInCode) {
    case "off":
      return `${service} isn't switched on here yet.`;
    case "denied":
      return `You didn't allow Nomad on ${service}.`;
    case "incomplete":
      return "That sign-in link was not complete. Start again from this page.";
    case "browser":
      return `That ${service} sign-in wasn't started from this browser. Start again from this page, in the same browser.`;
    case "expired":
      return "That sign-in expired. Start again from this page.";
    default:
      return `${service} didn't finish the sign-in. Try again.`;
  }
}

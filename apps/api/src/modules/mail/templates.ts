/** Plain-text emails in the Mercury voice: short, direct, no hype, one clear action. */
import type { Mail } from "./mailer.js";

const sign = "\n\nMercury";

export function verifyEmail(to: string, username: string, link: string): Mail {
  return {
    kind: "verify_email",
    to,
    subject: "Confirm your email for Mercury",
    text: `Hi ${username},

Open this link to confirm your email and sign in:

${link}

The link works once and expires in 24 hours. If you didn't create a Mercury account, ignore this email and nothing happens.${sign}`,
  };
}

export function signupAttemptExisting(to: string, username: string, loginLink: string, forgotLink: string): Mail {
  return {
    kind: "signup_existing",
    to,
    subject: "Someone tried to sign up with your email",
    text: `Hi ${username},

Someone tried to create a new Mercury account with this email address. It already belongs to your account, so nothing was created.

If that was you, sign in instead:
${loginLink}

Forgot your password? Reset it here:
${forgotLink}

If it wasn't you, you can ignore this email. Your account has not changed.${sign}`,
  };
}

export function resetPassword(to: string, username: string, link: string): Mail {
  return {
    kind: "reset_password",
    to,
    subject: "Reset your Mercury password",
    text: `Hi ${username},

Open this link to choose a new password:

${link}

The link works once and expires in 1 hour. Resetting signs you out on every device.

If you didn't ask for this, ignore this email. Your password stays the same.${sign}`,
  };
}

export function passwordChanged(to: string, username: string, how: "reset" | "change", forgotLink: string): Mail {
  const what = how === "reset" ? "was reset, and every device was signed out" : "was changed, and your other devices were signed out";
  return {
    kind: "password_changed",
    to,
    subject: "Your Mercury password changed",
    text: `Hi ${username},

The password for your Mercury account ${what}.

If this was you, there is nothing else to do.

If it wasn't, reset your password now:
${forgotLink}${sign}`,
  };
}

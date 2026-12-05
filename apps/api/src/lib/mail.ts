import { config, isProd } from "../config.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export const mailEnabled = () => !!config.mail.resendKey;

/** Last messages sent, kept in memory for local development and tests. */
export const outbox: (Mail & { at: string })[] = [];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A small, readable email: one heading, one paragraph, one button. */
export function layout(o: { heading: string; body: string; cta: string; url: string; foot: string }): { text: string; html: string } {
  const text = `${o.heading}\n\n${o.body}\n\n${o.cta}: ${o.url}\n\n${o.foot}`;
  const html = `<!doctype html><html><body style="margin:0;background:#0e0d0c;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#f3eee8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:48px 16px">
<table role="presentation" width="440" cellpadding="0" cellspacing="0" style="max-width:440px;background:#171513;border-radius:20px;padding:36px">
<tr><td style="font-size:22px;font-weight:600;letter-spacing:-.01em;padding-bottom:12px">${esc(o.heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.55;color:#bdb5ab;padding-bottom:28px">${esc(o.body)}</td></tr>
<tr><td><a href="${esc(o.url)}" style="display:inline-block;background:#fe711d;color:#1a0d04;text-decoration:none;font-weight:600;font-size:15px;padding:13px 22px;border-radius:999px">${esc(o.cta)}</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#7d756c;padding-top:28px">${esc(o.foot)}</td></tr>
</table></td></tr></table></body></html>`;
  return { text, html };
}

export async function sendMail(m: Mail, log?: { info: (o: any, msg?: string) => void; warn: (o: any, msg?: string) => void }): Promise<boolean> {
  outbox.unshift({ ...m, at: new Date().toISOString() });
  outbox.length = Math.min(outbox.length, 50);
  if (!config.mail.resendKey) {
    if (!isProd) log?.info({ to: m.to, subject: m.subject, text: m.text }, "mail (not sent, no RESEND_API_KEY)");
    return false;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${config.mail.resendKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: config.mail.from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
    });
    if (!res.ok) {
      log?.warn({ status: res.status }, "mail provider rejected the message");
      return false;
    }
    return true;
  } catch (err) {
    log?.warn({ err }, "mail send failed");
    return false;
  }
}

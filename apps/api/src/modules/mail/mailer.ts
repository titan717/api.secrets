/**
 * Mail adapter. Resend (RESEND_API_KEY) or SMTP (SMTP_URL) in production; the console
 * mailer logs each message and keeps the last 100 in memory for the dev outbox and tests.
 */
import type { Config } from "../../config.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Tag for logs and the dev outbox, e.g. "verify_email". Never contains secrets. */
  kind: string;
}

export interface OutboxEntry extends Mail {
  id: number;
  at: string;
  /** First https?:// link in the text (verify/reset link), for dev tooling. */
  link: string | null;
}

export interface Mailer {
  kind: "resend" | "smtp" | "console";
  send(mail: Mail): Promise<void>;
  /** For /ready: can we reach the provider? Console is always ready. */
  ready(): Promise<{ ok: boolean; detail?: string }>;
  close(): Promise<void>;
}

interface Log {
  info(o: object, m: string): void;
  warn(o: object, m: string): void;
}

const outbox: OutboxEntry[] = [];
let outboxSeq = 0;
export const devOutbox = () => outbox.slice().reverse();
export const clearOutbox = () => void outbox.splice(0);

function consoleMailer(log: Log, printBodies: boolean): Mailer {
  return {
    kind: "console",
    async send(mail) {
      const link = mail.text.match(/https?:\/\/\S+/)?.[0] ?? null;
      outbox.push({ ...mail, id: ++outboxSeq, at: new Date().toISOString(), link });
      if (outbox.length > 100) outbox.shift();
      // Dev only (production refuses the console mailer): print the link so you can click it.
      if (printBodies) log.info({ mail: { kind: mail.kind, to: mail.to, subject: mail.subject, link } }, `mail (console): ${mail.subject} -> ${mail.to}${link ? `\n  ${link}` : ""}`);
    },
    async ready() {
      return { ok: true, detail: "console" };
    },
    async close() {},
  };
}

function resendMailer(key: string, from: string, log: Log): Mailer {
  return {
    kind: "resend",
    async send(mail) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        log.warn({ mail: { kind: mail.kind, status: res.status } }, `resend rejected mail: ${body.slice(0, 200)}`);
        throw new Error(`resend responded ${res.status}`);
      }
      log.info({ mail: { kind: mail.kind } }, "mail sent (resend)");
    },
    async ready() {
      // Resend has no free ping; a configured key is the best signal without sending.
      return { ok: true, detail: "resend" };
    },
    async close() {},
  };
}

async function smtpMailer(url: string, from: string, log: Log): Promise<Mailer> {
  const nodemailer = (await import("nodemailer")).default;
  const transport = nodemailer.createTransport(url);
  return {
    kind: "smtp",
    async send(mail) {
      await transport.sendMail({ from, to: mail.to, subject: mail.subject, text: mail.text });
      log.info({ mail: { kind: mail.kind } }, "mail sent (smtp)");
    },
    async ready() {
      try {
        await transport.verify();
        return { ok: true, detail: "smtp" };
      } catch (e) {
        return { ok: false, detail: `smtp: ${(e as Error).message}` };
      }
    },
    async close() {
      transport.close();
    },
  };
}

let current: Mailer | null = null;

export async function initMailer(cfg: Config, log: Log): Promise<Mailer> {
  const m = cfg.mailer;
  current =
    m.kind === "resend" && m.resendKey
      ? resendMailer(m.resendKey, m.from, log)
      : m.kind === "smtp" && m.smtpUrl
        ? await smtpMailer(m.smtpUrl, m.from, log)
        : consoleMailer(log, cfg.env !== "test");
  return current;
}

export function mailer(): Mailer {
  if (!current) throw new Error("mailer not initialised");
  return current;
}

/**
 * Fire-and-forget send: mail failures are logged, never surfaced to the caller, so
 * response timing and bodies stay identical whether or not an email went out.
 */
export function sendLater(mail: Mail, log: Log) {
  void mailer()
    .send(mail)
    .catch((e: Error) => log.warn({ mail: { kind: mail.kind }, err: e.message }, "mail failed"));
}

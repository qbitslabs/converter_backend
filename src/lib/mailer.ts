import nodemailer, { type Transporter } from "nodemailer";
import { config } from "../config.js";
import type { EmailContent } from "./emailTemplates.js";

export interface SentMail extends EmailContent {
  to: string;
}

export interface Mailer {
  send(to: string, content: EmailContent): Promise<void>;
}

class SmtpMailer implements Mailer {
  private transporter: Transporter;

  constructor() {
    this.transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      requireTLS: !config.smtp.secure && (config.isProduction || config.smtp.host === "smtp.gmail.com"),
      // Nodemailer's defaults wait 2 minutes. The admin client gives up at 20s, so a blocked
      // SMTP port (Render free tier blocks 465/587) surfaced as a generic timeout.
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 20_000,
    });
  }

  async send(to: string, content: EmailContent): Promise<void> {
    await this.transporter.sendMail({ from: config.smtp.from, to, ...content });
  }
}

/** Used when SMTP is not configured outside production. Logs metadata only, never the body (it contains OTPs). */
class DisabledMailer implements Mailer {
  async send(to: string, content: EmailContent): Promise<void> {
    console.warn(`[mail] SMTP not configured; email "${content.subject.replace(/\d{6}/g, "******")}" to ${to} was NOT sent.`);
  }
}

/** In-memory mailbox for automated tests. */
export class MemoryMailer implements Mailer {
  public readonly outbox: SentMail[] = [];
  async send(to: string, content: EmailContent): Promise<void> {
    this.outbox.push({ to, ...content });
  }
  clear(): void {
    this.outbox.length = 0;
  }
}

let mailer: Mailer = config.smtp.host ? new SmtpMailer() : new DisabledMailer();

export function getMailer(): Mailer {
  return mailer;
}

export function setMailer(next: Mailer): void {
  mailer = next;
}

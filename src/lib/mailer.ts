import nodemailer, { type Transporter } from "nodemailer";
import { config } from "../config.js";
import type { EmailContent } from "./emailTemplates.js";

export interface SentMail extends EmailContent {
  to: string;
}

export interface Mailer {
  send(to: string, content: EmailContent): Promise<void>;
}

const SEND_TIMEOUT_MS = 22_000;
const HEALTH_TIMEOUT_MS = 8_000;
const HEALTH_INTERVAL_MS = 10 * 60 * 1000;

type FetchImpl = typeof fetch;

export class HttpMailer implements Mailer {
  constructor(
    private readonly options: { baseUrl: string; apiKey: string; timeoutMs?: number; fetchImpl?: FetchImpl },
  ) {}

  async send(to: string, content: EmailContent): Promise<void> {
    const url = `${this.options.baseUrl}/api/send`;
    const doFetch = this.options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          to,
          subject: content.subject,
          html: content.html,
          text: content.text,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? SEND_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      console.error(`[mail] Remote mailer request failed (${timedOut ? "timeout" : "unreachable"})`);
      throw new Error(timedOut ? "Email delivery failed (timeout)" : "Email delivery failed (unreachable)");
    }

    let success = false;
    try {
      const body = (await response.json()) as { success?: unknown };
      success = body?.success === true;
    } catch {
      success = false;
    }

    if (!response.ok || !success) {
      console.error(`[mail] Remote mailer rejected the message (status ${response.status})`);
      throw new Error(`Email delivery failed (${response.status})`);
    }

    console.info(`[mail] Remote mailer accepted the message (status ${response.status})`);
  }
}

/** Local development only, when MAILER_URL is not configured. Production must use HttpMailer. */
class SmtpMailer implements Mailer {
  private transporter: Transporter;

  constructor() {
    this.transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      requireTLS: !config.smtp.secure && config.smtp.host === "smtp.gmail.com",
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 20_000,
    });
  }

  async send(to: string, content: EmailContent): Promise<void> {
    await this.transporter.sendMail({ from: config.smtp.from, to, ...content });
  }
}

/** Used when no transport is configured outside production. Never logs subject, body, or OTP. */
class DisabledMailer implements Mailer {
  async send(to: string, _content: EmailContent): Promise<void> {
    console.warn(`[mail] No mail transport configured; message to ${to} was NOT sent.`);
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

function createDefaultMailer(): Mailer {
  if (config.mailer.url && config.mailer.apiKey) {
    return new HttpMailer({ baseUrl: config.mailer.url, apiKey: config.mailer.apiKey });
  }
  if (!config.isProduction && config.smtp.host) return new SmtpMailer();
  return new DisabledMailer();
}

let mailer: Mailer = createDefaultMailer();

export function getMailer(): Mailer {
  return mailer;
}

export function setMailer(next: Mailer): void {
  mailer = next;
}

/**
 * Liveness poll of the Vercel mailer. Monitoring only — it does not send mail
 * and does not keep a function warm. No-op when the remote mailer is not configured.
 */
export function startMailerHealthPoll(options?: { intervalMs?: number; fetchImpl?: FetchImpl }): () => void {
  if (!config.mailer.url) return () => undefined;

  const healthUrl = `${config.mailer.url}/api/health`;
  const doFetch = options?.fetchImpl ?? fetch;

  const ping = async () => {
    const started = Date.now();
    try {
      const response = await doFetch(healthUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      let ok = response.ok;
      try {
        const body = (await response.json()) as { success?: unknown };
        ok = response.ok && body?.success === true;
      } catch {
        ok = false;
      }
      console.info(`[mail] health ${ok ? "ok" : "not-ok"} status=${response.status} ms=${Date.now() - started}`);
    } catch (err) {
      const reason = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "unreachable";
      console.error(`[mail] health failed (${reason}) ms=${Date.now() - started}`);
    }
  };

  const timer = setInterval(() => void ping(), options?.intervalMs ?? HEALTH_INTERVAL_MS);
  timer.unref?.();
  void ping();
  return () => clearInterval(timer);
}

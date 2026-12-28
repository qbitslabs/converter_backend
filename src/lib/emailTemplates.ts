import { config } from "../config.js";

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

const BRAND = "Qbits Convert";
const ACCENT = "#4f46e5";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function layout(title: string, bodyHtml: string): string {
  const support = config.smtp.supportEmail
    ? `Need help? Contact <a href="mailto:${escapeHtml(config.smtp.supportEmail)}" style="color:${ACCENT}">${escapeHtml(config.smtp.supportEmail)}</a>.`
    : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
        <tr><td style="background:${ACCENT};padding:20px 28px">
          <span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:8px;background:#ffffff;color:${ACCENT};font-weight:700;font-size:15px;vertical-align:middle">Q</span>
          <span style="color:#ffffff;font-size:18px;font-weight:600;margin-left:10px;vertical-align:middle">${BRAND}</span>
        </td></tr>
        <tr><td style="padding:28px">${bodyHtml}</td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;line-height:18px">
          ${support} This is an automated message from ${BRAND}; please do not reply.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

export function signupCodeEmail(params: { otp: string; ttlMinutes: number }): EmailContent {
  const subject = `${params.otp} is your ${BRAND} registration code`;
  const intro = "Use this code to confirm your email address and finish creating your Qbits Convert license.";
  const html = layout(
    subject,
    `<p style="margin:0 0 20px;font-size:15px;line-height:22px">${intro}</p>
     <div style="text-align:center;margin:0 0 20px">
       <span style="display:inline-block;font-size:32px;letter-spacing:10px;font-weight:700;padding:14px 22px;border-radius:10px;background:#eef2ff;color:#1e1b4b;font-family:Consolas,Menlo,monospace">${params.otp}</span>
     </div>
     <p style="margin:0 0 8px;font-size:14px;color:#374151">This code expires in ${params.ttlMinutes} minutes and can be used only once.</p>
     <p style="margin:0;font-size:14px;color:#6b7280">Enter it on the registration form. If you did not expect this email, you can ignore it.</p>`,
  );
  const text = `${intro}\n\nYour code: ${params.otp}\n\nIt expires in ${params.ttlMinutes} minutes and can be used only once. Enter it on the registration form. If you did not expect this email, ignore it.\n\n- ${BRAND}`;
  return { subject, text, html };
}

export function backupEmailCodeEmail(params: { otp: string; ttlMinutes: number }): EmailContent {
  const subject = `${params.otp} is your ${BRAND} backup email code`;
  const intro = "Use this code to confirm this backup email for your Qbits Convert license.";
  const html = layout(
    subject,
    `<p style="margin:0 0 20px;font-size:15px;line-height:22px">${intro}</p>
     <div style="text-align:center;margin:0 0 20px">
       <span style="display:inline-block;font-size:32px;letter-spacing:10px;font-weight:700;padding:14px 22px;border-radius:10px;background:#eef2ff;color:#1e1b4b;font-family:Consolas,Menlo,monospace">${params.otp}</span>
     </div>
     <p style="margin:0 0 8px;font-size:14px;color:#374151">This code expires in ${params.ttlMinutes} minutes and can be used only once.</p>
     <p style="margin:0;font-size:14px;color:#6b7280">If you did not expect this email, you can ignore it.</p>`,
  );
  const text = `${intro}\n\nYour code: ${params.otp}\n\nIt expires in ${params.ttlMinutes} minutes and can be used only once. If you did not expect this email, ignore it.\n\n- ${BRAND}`;
  return { subject, text, html };
}

export function otpEmail(params: { name: string; otp: string; purpose: "LOGIN" | "RECOVERY"; ttlMinutes: number }): EmailContent {
  const recovery = params.purpose === "RECOVERY";
  const subject = recovery
    ? `${params.otp} is your ${BRAND} device recovery code`
    : `${params.otp} is your ${BRAND} verification code`;
  const intro = recovery
    ? "We received a request to recover access and replace a registered device on your account."
    : "Use the code below to sign in and activate Qbits Convert on this computer.";
  const html = layout(
    subject,
    `<p style="margin:0 0 12px;font-size:15px">Hi ${escapeHtml(params.name)},</p>
     <p style="margin:0 0 20px;font-size:15px;line-height:22px">${intro}</p>
     <div style="text-align:center;margin:0 0 20px">
       <span style="display:inline-block;font-size:32px;letter-spacing:10px;font-weight:700;padding:14px 22px;border-radius:10px;background:#eef2ff;color:#1e1b4b;font-family:Consolas,Menlo,monospace">${params.otp}</span>
     </div>
     <p style="margin:0 0 8px;font-size:14px;color:#374151">This code expires in ${params.ttlMinutes} minutes and can be used only once.</p>
     <p style="margin:0;font-size:14px;color:#6b7280">If you did not request this code, you can ignore this email. Never share this code with anyone, including ${BRAND} staff.</p>`,
  );
  const text = `Hi ${params.name},\n\n${intro}\n\nYour code: ${params.otp}\n\nIt expires in ${params.ttlMinutes} minutes and can be used only once. If you did not request it, ignore this email. Never share this code.\n\n- ${BRAND}`;
  return { subject, text, html };
}

export function deviceReplacedEmail(params: {
  name: string;
  oldDeviceName: string;
  oldPlatform: string;
  newDeviceName: string;
  newPlatform: string;
  when: Date;
}): EmailContent {
  const subject = `${BRAND}: a device on your account was replaced`;
  const when = params.when.toUTCString();
  const html = layout(
    subject,
    `<p style="margin:0 0 12px;font-size:15px">Hi ${escapeHtml(params.name)},</p>
     <p style="margin:0 0 16px;font-size:15px;line-height:22px">A registered device on your ${BRAND} license was replaced using email verification.</p>
     <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font-size:14px;border:1px solid #e5e7eb;border-radius:8px;margin:0 0 16px">
       <tr><td style="padding:10px 14px;color:#6b7280;width:40%">Removed device</td><td style="padding:10px 14px">${escapeHtml(params.oldDeviceName)} (${escapeHtml(params.oldPlatform)})</td></tr>
       <tr><td style="padding:10px 14px;color:#6b7280;border-top:1px solid #e5e7eb">New device</td><td style="padding:10px 14px;border-top:1px solid #e5e7eb">${escapeHtml(params.newDeviceName)} (${escapeHtml(params.newPlatform)})</td></tr>
       <tr><td style="padding:10px 14px;color:#6b7280;border-top:1px solid #e5e7eb">Time (UTC)</td><td style="padding:10px 14px;border-top:1px solid #e5e7eb">${escapeHtml(when)}</td></tr>
     </table>
     <p style="margin:0;font-size:14px;color:#b91c1c">If you did not make this change, contact support immediately so we can secure your license.</p>`,
  );
  const text = `Hi ${params.name},\n\nA registered device on your ${BRAND} license was replaced using email verification.\n\nRemoved device: ${params.oldDeviceName} (${params.oldPlatform})\nNew device: ${params.newDeviceName} (${params.newPlatform})\nTime (UTC): ${when}\n\nIf you did not make this change, contact support immediately.\n\n- ${BRAND}`;
  return { subject, text, html };
}

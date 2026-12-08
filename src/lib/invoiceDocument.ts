import { config } from "../config.js";

export const COMPANY = {
  brand: "QBITS Labs",
  legalName: "Quantum Bits IT Solutions",
  product: "Qbits Convert",
  website: "https://qbitslabs.com",
  websiteLabel: "qbitslabs.com",
  email: "info@qbitslabs.com",
  supportEmail: config.smtp.supportEmail || "support@qbitslabs.com",
};

export interface InvoiceView {
  number: string;
  issuedAt: Date;
  billToName: string;
  billToEmail: string;
  billToPhone: string | null;
  description: string;
  amount: string;
  currency: string;
  transactionId: string | null;
  paymentSource: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function money(amount: string, currency: string): string {
  const n = Number(amount);
  if (currency === "INR") {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(n);
  }
  return `${currency} ${n.toFixed(2)}`;
}

function issuedOn(date: Date): string {
  return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Kolkata" }).format(date);
}

export function invoiceEmail(invoice: InvoiceView): { subject: string; text: string; html: string } {
  const total = money(invoice.amount, invoice.currency);
  const when = issuedOn(invoice.issuedAt);
  const subject = `${COMPANY.brand} invoice ${invoice.number}`;
  const source = invoice.paymentSource === "RAZORPAY" ? "Razorpay" : "Recorded by QBITS Labs";
  const reference = invoice.transactionId ?? "—";
  const phone = invoice.billToPhone ?? "—";

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#eef1f6;font-family:Georgia,'Times New Roman',serif;color:#1c2430">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f6;padding:32px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;background:#ffffff;border:1px solid #d8dee8">
        <tr><td style="background:#162033;padding:28px 36px">
          <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#ffffff;font-size:22px;font-weight:700;letter-spacing:0.4px">${COMPANY.brand}</div>
          <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#c5d0e0;font-size:13px;margin-top:4px">${COMPANY.legalName}</div>
        </td></tr>
        <tr><td style="padding:28px 36px 8px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="vertical-align:top">
                <div style="font-size:12px;letter-spacing:1.5px;color:#64748b;font-weight:700">INVOICE</div>
                <div style="font-size:20px;font-weight:700;margin-top:4px">${escapeHtml(invoice.number)}</div>
              </td>
              <td style="vertical-align:top;text-align:right;font-size:13px;line-height:20px;color:#334155">
                <div><span style="color:#64748b">Date</span> ${escapeHtml(when)}</div>
                <div><span style="color:#64748b">Status</span> <span style="color:#047857;font-weight:700">Paid</span></div>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:8px 36px 20px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td width="50%" style="vertical-align:top;padding:12px 16px 12px 0">
                <div style="font-size:11px;letter-spacing:1px;color:#64748b;font-weight:700">FROM</div>
                <div style="margin-top:6px;font-size:14px;line-height:21px">
                  <strong>${COMPANY.brand}</strong><br>
                  ${COMPANY.legalName}<br>
                  <a href="${COMPANY.website}" style="color:#3730a3;text-decoration:none">${COMPANY.websiteLabel}</a><br>
                  <a href="mailto:${COMPANY.email}" style="color:#3730a3;text-decoration:none">${COMPANY.email}</a>
                </div>
              </td>
              <td width="50%" style="vertical-align:top;padding:12px 0 12px 16px">
                <div style="font-size:11px;letter-spacing:1px;color:#64748b;font-weight:700">BILLED TO</div>
                <div style="margin-top:6px;font-size:14px;line-height:21px">
                  <strong>${escapeHtml(invoice.billToName)}</strong><br>
                  ${escapeHtml(invoice.billToEmail)}<br>
                  ${escapeHtml(phone)}
                </div>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 36px 8px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
            <tr style="background:#f8fafc">
              <th align="left" style="padding:10px 12px;font-size:11px;letter-spacing:1px;color:#64748b;border-bottom:1px solid #e2e8f0">DESCRIPTION</th>
              <th align="right" style="padding:10px 12px;font-size:11px;letter-spacing:1px;color:#64748b;border-bottom:1px solid #e2e8f0">AMOUNT</th>
            </tr>
            <tr>
              <td style="padding:16px 12px;font-size:14px;line-height:21px;border-bottom:1px solid #e2e8f0">${escapeHtml(invoice.description).replace(/\n/g, "<br>")}</td>
              <td align="right" style="padding:16px 12px;font-size:14px;border-bottom:1px solid #e2e8f0;white-space:nowrap">${escapeHtml(total)}</td>
            </tr>
            <tr>
              <td style="padding:14px 12px;font-size:14px;font-weight:700">Total paid</td>
              <td align="right" style="padding:14px 12px;font-size:18px;font-weight:700;color:#162033">${escapeHtml(total)}</td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:8px 36px 28px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:#475569">
          <div>Payment reference: <strong style="color:#1c2430">${escapeHtml(reference)}</strong></div>
          <div>Payment source: ${escapeHtml(source)}</div>
          <div style="margin-top:14px">Questions about this invoice? Write to <a href="mailto:${escapeHtml(COMPANY.supportEmail)}" style="color:#3730a3;text-decoration:none">${escapeHtml(COMPANY.supportEmail)}</a> or visit <a href="${COMPANY.website}" style="color:#3730a3;text-decoration:none">${COMPANY.websiteLabel}</a>.</div>
        </td></tr>
        <tr><td style="background:#f8fafc;padding:14px 36px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0">
          This invoice was generated by ${COMPANY.brand} for a ${COMPANY.product} license. Please keep it for your records.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const text = [
    `${COMPANY.brand} — ${COMPANY.legalName}`,
    `${COMPANY.websiteLabel} · ${COMPANY.email}`,
    ``,
    `INVOICE ${invoice.number}`,
    `Date: ${when}`,
    `Status: Paid`,
    ``,
    `Billed to: ${invoice.billToName}`,
    invoice.billToEmail,
    phone,
    ``,
    invoice.description,
    `Amount: ${total}`,
    `Total paid: ${total}`,
    ``,
    `Payment reference: ${reference}`,
    `Payment source: ${source}`,
    ``,
    `Support: ${COMPANY.supportEmail}`,
  ].join("\n");

  return { subject, text, html };
}

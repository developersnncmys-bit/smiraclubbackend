/**
 * The invoice for a membership payment, as a page anyone holding the link
 * can open, print or save as a PDF — the link that goes on WhatsApp.
 *
 * The link carries a signature made from the membership's id, so it cannot
 * be guessed or walked through for other people's invoices.
 *
 * Company details come from the server's .env, so they can be filled in
 * without a code change:
 *   COMPANY_NAME, COMPANY_ADDRESS, COMPANY_GSTIN, COMPANY_PHONE, COMPANY_EMAIL
 *   API_PUBLIC_URL (default https://api.smiraclub.com)
 */
const crypto = require('crypto');

const env = (k, d = '') => String(process.env[k] || d).trim();
const secret = () => env('INVOICE_SECRET') || env('JWT_SECRET') || 'smira-invoice';

const tokenFor = (id) => crypto.createHmac('sha256', secret()).update(`membership-invoice:${id}`).digest('hex').slice(0, 32);

function validToken(id, token) {
  const want = tokenFor(id);
  const got = String(token || '');
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

/** The address of this membership's invoice. */
const linkFor = (m) => `${env('API_PUBLIC_URL', 'https://api.smiraclub.com').replace(/\/+$/, '')}/api/invoice/m/${m._id}/${tokenFor(m._id)}`;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const day = (d) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—';

/** What the invoice says, worked out once for the page and the WhatsApp. */
async function detailsFor(m) {
  const Invoice = require('../models/Invoice');
  const inv = await Invoice.findOne({ membership: m._id }).sort({ createdAt: -1 }).lean().catch(() => null);
  const amount = Number(inv?.baseAmount || m.amount || 0);
  const discount = Number(inv?.discount ?? m.discount ?? 0);
  const tax = Number(inv?.tax ?? m.tax ?? 0);
  const fee = Number(m.processingFee || 0);
  const paid = Number(inv?.paid || m.paid || inv?.amount || Math.max(0, amount - discount + tax + fee));
  const issued = inv?.issuedOn || m.activation?.activatedOn || m.startedOn || m.receivedOn || m.createdAt || new Date();
  const year = new Date(issued).getFullYear();
  return {
    number: inv?.code || `SMC/${year}/${m.memberId || m.code}`,
    date: issued,
    amount,
    discount,
    tax,
    fee,
    paid,
  };
}

/** The invoice page. */
function page(m, d) {
  const company = {
    name: env('COMPANY_NAME', 'Smira Club'),
    address: env('COMPANY_ADDRESS'),
    gstin: env('COMPANY_GSTIN'),
    phone: env('COMPANY_PHONE', '9833733477 | 9833733977'),
    email: env('COMPANY_EMAIL', 'support@smira.club'),
  };
  const row = (label, value, strong) =>
    `<tr${strong ? ' class="total"' : ''}><td>${esc(label)}</td><td class="r">${esc(value)}</td></tr>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invoice ${esc(d.number)} · ${esc(company.name)}</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#f3f5f8;font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#14202e}
  .sheet{max-width:760px;margin:24px auto;background:#fff;border-radius:14px;box-shadow:0 2px 14px rgba(20,32,46,.08);padding:32px}
  .top{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;border-bottom:2px solid #123a63;padding-bottom:16px}
  h1{margin:0;font-size:22px;color:#123a63} .muted{color:#5b6b7c;font-size:12.5px} .tag{font-size:20px;font-weight:800;letter-spacing:.06em;color:#123a63;text-align:right}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin:20px 0} h2{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5b6b7c;margin:0 0 6px}
  table{width:100%;border-collapse:collapse;margin-top:8px} td{padding:9px 0;border-bottom:1px solid #e7ebf0} .r{text-align:right}
  tr.total td{font-weight:800;font-size:16px;border-bottom:none;border-top:2px solid #123a63}
  .paid{display:inline-block;margin-top:14px;background:#e7f7ee;color:#137a43;font-weight:700;border-radius:999px;padding:4px 12px;font-size:12px}
  .foot{margin-top:24px;font-size:12px;color:#5b6b7c;text-align:center}
  .btn{display:block;width:100%;max-width:760px;margin:0 auto 24px;padding:14px;border:0;border-radius:10px;background:#123a63;color:#fff;font-weight:700;font-size:15px;cursor:pointer}
  @media (max-width:560px){.sheet{margin:0;border-radius:0;padding:20px}.grid{grid-template-columns:1fr}}
  @media print{body{background:#fff}.sheet{box-shadow:none;margin:0}.btn{display:none}}
</style></head><body>
<div class="sheet">
  <div class="top">
    <div>
      <h1>${esc(company.name)}</h1>
      ${company.address ? `<div class="muted">${esc(company.address)}</div>` : ''}
      ${company.gstin ? `<div class="muted">GSTIN: ${esc(company.gstin)}</div>` : ''}
      <div class="muted">${esc(company.phone)} · ${esc(company.email)}</div>
    </div>
    <div>
      <div class="tag">INVOICE</div>
      <div class="muted" style="text-align:right">No. ${esc(d.number)}<br>Date: ${esc(day(d.date))}</div>
    </div>
  </div>
  <div class="grid">
    <div>
      <h2>Billed to</h2>
      <div><strong>${esc(m.name)}</strong></div>
      ${m.phone ? `<div class="muted">${esc(m.phone)}</div>` : ''}
      ${m.email ? `<div class="muted">${esc(m.email)}</div>` : ''}
      ${m.city ? `<div class="muted">${esc(m.city)}</div>` : ''}
    </div>
    <div>
      <h2>Membership</h2>
      <div><strong>Smira Club ${esc(m.planName || '')} Membership</strong></div>
      <div class="muted">Member ID: ${esc(m.memberId || m.code)}</div>
      <div class="muted">Valid: ${esc(day(m.activation?.activatedOn || m.startedOn))} – ${esc(day(m.expiresOn))}</div>
    </div>
  </div>
  <table>
    ${row(`Smira Club ${m.planName || ''} Membership fee`, rupees(d.amount))}
    ${d.discount ? row('Discount', `− ${rupees(d.discount)}`) : ''}
    ${d.tax ? row('Taxes', rupees(d.tax)) : ''}
    ${d.fee ? row('Payment processing fee (2.36%)', rupees(d.fee)) : ''}
    ${row(d.tax ? 'Total paid' : 'Total paid (taxes included)', rupees(d.paid), true)}
  </table>
  <span class="paid">✓ PAID${m.paidVia ? ` · ${esc(m.paidVia)}` : ''}${m.paymentRef || m.razorpayPaymentId ? ` · Ref ${esc(m.paymentRef || m.razorpayPaymentId)}` : ''}</span>
  <div class="foot">Thank you for joining the Smira Club family! ❤️ Sweet Memories is Really Affordable!<br>This is a computer-generated invoice.</div>
</div>
<button class="btn" onclick="window.print()">Download / Save as PDF</button>
</body></html>`;
}

module.exports = { tokenFor, validToken, linkFor, detailsFor, page };

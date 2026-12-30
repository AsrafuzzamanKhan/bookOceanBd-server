// Sends order-status notification emails to customers via Gmail SMTP.
//
// Requires two env vars (see .env):
//   EMAIL_USER          - the Gmail address to send from
//   EMAIL_APP_PASSWORD   - a Gmail "App Password" for that account (NOT the
//                          normal login password - Gmail requires 2-Step
//                          Verification to be enabled before it will issue one)
//
// If those env vars aren't set, sendOrderStatusEmail() silently no-ops
// (logged once) so the rest of the app keeps working without email configured.
const nodemailer = require("nodemailer");
const fs = require("fs");
const path = require("path");

const EMAIL_USER = process.env.EMAIL_USER;
const EMAIL_APP_PASSWORD = process.env.EMAIL_APP_PASSWORD;
const isConfigured = Boolean(EMAIL_USER && EMAIL_APP_PASSWORD);

if (!isConfigured) {
  console.warn(
    "[mailer] EMAIL_USER / EMAIL_APP_PASSWORD not set - order status emails are disabled."
  );
}

const transporter = isConfigured
  ? nodemailer.createTransport({
      service: "gmail",
      auth: { user: EMAIL_USER, pass: EMAIL_APP_PASSWORD },
    })
  : null;

const FROM = `"Book Ocean BD" <${EMAIL_USER}>`;
const SITE_URL = (process.env.CLIENT_URL || "https://bookoceanbd.com").replace(/\/+$/, "");
const BOOKS_URL = `${SITE_URL}/books`;

// embedded via cid so it renders inline without depending on external image
// hosting - see LOGO_ATTACHMENT below
const LOGO_PATH = path.join(__dirname, "assets", "logo.jpg");
const LOGO_CID = "bookoceanbd-logo";
const LOGO_ATTACHMENT = fs.existsSync(LOGO_PATH)
  ? [{ filename: "logo.jpg", path: LOGO_PATH, cid: LOGO_CID }]
  : [];
if (LOGO_ATTACHMENT.length === 0) {
  console.warn(`[mailer] logo not found at ${LOGO_PATH} - emails will send without it.`);
}

// ---- shared look -----------------------------------------------------------
// Emails are built with tables + inline styles on purpose: Gmail, Outlook and
// most phone mail apps ignore <style> blocks, flexbox and grid.
const FONT = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const C = {
  ink: "#0f172a",
  text: "#334155",
  muted: "#64748b",
  faint: "#94a3b8",
  line: "#e2e8f0",
  soft: "#f8fafc",
  page: "#f1f5f9",
  brand: "#1d4ed8",
  green: "#15803d",
  greenBg: "#dcfce7",
  red: "#b91c1c",
  redBg: "#fee2e2",
};

function escapeHtml(str = "") {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ৳1,250 instead of ৳1250
function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "৳0";
  return `৳${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// order.date is stored as 'yyyy-MM-dd HH:mm:ss' (see Checkout.jsx) -
// shown as "8 November 2026" and "3:45 PM"
function formatOrderDate(order) {
  const m = (order.date || "").match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?/);
  if (!m) return { date: escapeHtml(order.date || ""), time: "" };
  const [, y, mo, d, h, mi] = m;
  const date = `${Number(d)} ${MONTHS[Number(mo) - 1] || mo} ${y}`;
  if (h === undefined) return { date, time: "" };
  const hour = Number(h);
  const time = `${hour % 12 || 12}:${mi} ${hour < 12 ? "AM" : "PM"}`;
  return { date, time };
}

function areaLabel(area) {
  if (area === "dhaka") return "Inside Dhaka";
  if (area === "outside") return "Outside Dhaka";
  return "";
}

function button(href, label) {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin: 28px auto 4px;">
      <tr><td bgcolor="${C.ink}" style="border-radius: 6px;">
        <a href="${href}" style="display:inline-block; padding: 13px 30px; font-family:${FONT}; font-size: 14px; font-weight: 600; color:#ffffff; text-decoration:none; border-radius: 6px;">${label}</a>
      </td></tr>
    </table>`;
}

// the logo sits in the footer (it was asked to be at the end, not the top);
// the header uses a text wordmark
const LOGO_FOOTER_HTML = LOGO_ATTACHMENT.length
  ? `<img src="cid:${LOGO_CID}" alt="Book Ocean BD" width="56" style="display:block; margin: 0 auto 12px; border:0;" />`
  : "";

const FOOTER_LINK = `color:${C.text}; text-decoration:none;`;
const SUPPORT_FOOTER_HTML = `
  ${LOGO_FOOTER_HTML}
  <p style="margin: 0 0 6px; font-size: 13px; color:${C.text}; text-align:center;">Questions about your order? We're happy to help.</p>
  <p style="margin: 0 0 6px; font-size: 13px; color:${C.text}; text-align:center;">
    <a href="tel:+8801568175528" style="${FOOTER_LINK}">+88 01568175528</a>
    &nbsp;&middot;&nbsp;
    <a href="mailto:info@bookoceanbd.com" style="${FOOTER_LINK}">info@bookoceanbd.com</a>
  </p>
  <p style="margin: 0 0 14px; font-size: 13px; text-align:center;">
    <a href="https://m.me/bookoceanbd" style="color:${C.brand}; text-decoration:none;">Messenger</a>
    &nbsp;&middot;&nbsp;
    <a href="https://www.facebook.com/bookoceanbd/" style="color:${C.brand}; text-decoration:none;">Facebook</a>
    &nbsp;&middot;&nbsp;
    <a href="https://www.instagram.com/bookoceanbd/" style="color:${C.brand}; text-decoration:none;">Instagram</a>
  </p>
  <p style="margin: 0; font-size: 12px; color:${C.faint}; text-align:center;">Book Ocean BD &middot; <a href="${SITE_URL}" style="color:${C.faint}; text-decoration:none;">bookoceanbd.com</a></p>
`;

// wraps any email body: grey page, white 600px card, dark brand header,
// light footer with contact details. `preheader` is the grey preview line
// shown next to the subject in the inbox list.
function buildLayout(innerHtml, { preheader = "" } = {}) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light" />
  <meta name="supported-color-schemes" content="light" />
  <title>Book Ocean BD</title>
</head>
<body style="margin:0; padding:0; background:${C.page};">
  <div style="display:none; max-height:0; overflow:hidden; opacity:0; color:transparent; mso-hide:all;">${escapeHtml(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
    <tr><td align="center" style="padding: 24px 12px;">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%; max-width:600px; background:#ffffff; border:1px solid ${C.line}; border-radius: 8px; font-family:${FONT}; color:${C.ink};">
        <tr><td bgcolor="${C.ink}" style="background:${C.ink}; padding: 20px 32px; border-radius: 8px 8px 0 0;">
          <span style="font-size: 18px; font-weight: 700; letter-spacing: 0.5px; color:#ffffff;">Book Ocean BD</span>
          <span style="display:block; font-size: 12px; color:${C.faint}; margin-top: 2px;">Original books, delivered across Bangladesh</span>
        </td></tr>
        <tr><td style="padding: 32px 32px 28px; font-size: 14px; line-height: 1.6; color:${C.text};">
          ${innerHtml}
        </td></tr>
        <tr><td bgcolor="${C.soft}" style="background:${C.soft}; padding: 24px 32px; border-top:1px solid ${C.line}; border-radius: 0 0 8px 8px;">
          ${SUPPORT_FOOTER_HTML}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// "Inside Dhaka" vs "Outside Dhaka" is chosen at checkout (see Checkout.jsx,
// order.data.area is 'dhaka' | 'outside') - fall back to mentioning both if
// it's missing on an older order.
function deliveryEstimateHtml(order) {
  const area = order.data?.area;
  if (area === "dhaka") {
    return "Inside Dhaka orders are usually delivered within <strong>72 hours</strong>.";
  }
  if (area === "outside") {
    return "Outside Dhaka orders are usually delivered within <strong>3-4 days</strong>.";
  }
  return "Delivery usually takes up to <strong>72 hours inside Dhaka</strong>, or <strong>3-4 days outside Dhaka</strong>.";
}

// A full Mongo ObjectId (24 hex chars) is not something a customer wants to
// read in an email - derive a short 4-digit numeric reference instead.
// Not guaranteed globally unique (1-in-10000 chance of collision between any
// two orders), but it's just a display reference; support can always look an
// order up by email/date, and the admin dashboard has the real _id.
function shortInvoiceId(order) {
  const hex = order._id?.toString();
  if (!hex) return "----";
  const num = BigInt("0x" + hex) % 10000n;
  return num.toString().padStart(4, "0");
}

function statusBadge(label, color, bg) {
  return `<span style="display:inline-block; padding: 4px 10px; border-radius: 999px; background:${bg}; color:${color}; font-size: 11px; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase;">${label}</span>`;
}

// top block of an invoice: "INVOICE #1234" on the left, status + date on the right
function invoiceHeaderHtml(order, { title = "Invoice", badge = "" } = {}) {
  const { date, time } = formatOrderDate(order);
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px;">
      <tr>
        <td valign="top" style="padding: 0;">
          <div style="font-size: 12px; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; color:${C.muted};">${title}</div>
          <div style="font-size: 26px; font-weight: 700; color:${C.ink}; line-height: 1.2;">#${shortInvoiceId(order)}</div>
        </td>
        <td valign="top" align="right" style="padding: 0; font-size: 13px; color:${C.muted}; line-height: 1.7;">
          ${badge}<br/>
          ${date}${time ? ` &middot; ${time}` : ""}<br/>
          Cash on Delivery
        </td>
      </tr>
    </table>`;
}

// "Deliver to" block: name, phone, address, delivery area
function deliverToHtml(order) {
  const c = order.data || {};
  const area = areaLabel(c.area);
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.soft}" style="background:${C.soft}; border:1px solid ${C.line}; border-radius: 6px; margin: 0 0 24px;">
      <tr><td style="padding: 16px 18px; font-size: 13px; line-height: 1.6; color:${C.text};">
        <div style="font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color:${C.muted}; margin-bottom: 6px;">Deliver to</div>
        <div style="font-size: 14px; font-weight: 600; color:${C.ink};">${escapeHtml(c.name)}</div>
        ${c.phone ? `<div>${escapeHtml(c.phone)}</div>` : ""}
        ${c.address ? `<div>${escapeHtml(c.address)}</div>` : ""}
        ${area ? `<div style="color:${C.muted};">${area}</div>` : ""}
      </td></tr>
    </table>`;
}

const TH = `padding: 10px 12px; font-size: 11px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color:${C.muted}; border-bottom: 1px solid ${C.line};`;
const TD = `padding: 14px 12px; font-size: 14px; color:${C.ink}; border-bottom: 1px solid ${C.line}; vertical-align: top;`;

// itemised table + totals. dueLabel is the wording of the last line
// ("Amount due on delivery" for the customer, "Amount to collect" for admins)
function invoiceTableHtml(order, { dueLabel = "Amount due on delivery" } = {}) {
  let originalTotal = 0;
  let canShowSavings = true;
  const rows = (order.cart || [])
    .map((book) => {
      const unit = Number(book.discountPrice ?? book.price ?? 0);
      const qty = Number(book.quantity ?? 1) || 1;
      const original = Number(book.price);
      if (Number.isFinite(original) && original > 0) originalTotal += original * qty;
      else canShowSavings = false;
      const showOriginal = Number.isFinite(original) && original > unit;
      return `
        <tr>
          <td style="${TD}">
            <div style="font-weight: 600;">${escapeHtml(book.name)}</div>
            ${book.author ? `<div style="font-size: 12px; color:${C.muted};">by ${escapeHtml(book.author)}</div>` : ""}
          </td>
          <td align="center" style="${TD} text-align:center;">${qty}</td>
          <td align="right" style="${TD} text-align:right; white-space:nowrap;">
            ${money(unit)}
            ${showOriginal ? `<div style="font-size: 12px; color:${C.faint}; text-decoration: line-through;">${money(original)}</div>` : ""}
          </td>
          <td align="right" style="${TD} text-align:right; white-space:nowrap; font-weight: 600;">${money(unit * qty)}</td>
        </tr>`;
    })
    .join("");

  const subtotal = Number(order.total) || 0;
  const savings = canShowSavings ? Math.round(originalTotal - subtotal) : 0;
  const area = areaLabel(order.data?.area);
  const totalRow = (label, value, style = "") => `
    <tr>
      <td style="padding: 6px 12px; font-size: 14px; color:${C.text}; ${style}">${label}</td>
      <td align="right" style="padding: 6px 12px; font-size: 14px; color:${C.ink}; text-align:right; white-space:nowrap; ${style}">${value}</td>
    </tr>`;

  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse: collapse;">
      <thead>
        <tr bgcolor="${C.soft}" style="background:${C.soft};">
          <th align="left" style="${TH} text-align:left;">Item</th>
          <th align="center" style="${TH} text-align:center;">Qty</th>
          <th align="right" style="${TH} text-align:right;">Price</th>
          <th align="right" style="${TH} text-align:right;">Amount</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 8px;">
      <tr>
        <td width="40%" style="padding:0;"></td>
        <td width="60%" style="padding:0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            ${totalRow("Subtotal", money(subtotal))}
            ${totalRow(`Delivery${area ? ` <span style="color:${C.faint};">(${area})</span>` : ""}`, money(order.deliveryCharge))}
          </table>
        </td>
      </tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.ink}" style="background:${C.ink}; border-radius: 6px; margin-top: 14px;">
      <tr>
        <td style="padding: 14px 18px; font-size: 14px; color:#ffffff;">${dueLabel}</td>
        <td align="right" style="padding: 14px 18px; font-size: 20px; font-weight: 700; color:#ffffff; text-align:right; white-space:nowrap;">${money(order.totalAmount)}</td>
      </tr>
    </table>
    ${savings > 0 ? `<p style="margin: 10px 0 0; font-size: 13px; color:${C.green}; text-align:right;">You saved ${money(savings)} on this order.</p>` : ""}`;
}

function simpleItemListHtml(order) {
  const items = (order.cart || [])
    .map((book) => {
      const qty = Number(book.quantity ?? 1) || 1;
      return `
        <tr>
          <td style="${TD}">
            <div style="font-weight: 600;">${escapeHtml(book.name)}</div>
            ${book.author ? `<div style="font-size: 12px; color:${C.muted};">by ${escapeHtml(book.author)}</div>` : ""}
          </td>
          <td align="right" style="${TD} text-align:right; color:${C.muted}; white-space:nowrap;">Qty ${qty}</td>
        </tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse: collapse; border-top: 1px solid ${C.line};">${items}</table>`;
}

function buildOrderStatusHtml(order, status) {
  const name = escapeHtml(order.data?.name) || "there";
  const id = shortInvoiceId(order);

  if (status === "approve") {
    return buildLayout(
      `
      <p style="margin: 0 0 6px; font-size: 20px; font-weight: 700; color:${C.ink};">Your order is confirmed</p>
      <p style="margin: 0 0 28px;">Hi ${name}, thank you for shopping with Book Ocean BD. We're preparing your books now - your invoice is below.</p>
      ${invoiceHeaderHtml(order, { badge: statusBadge("Confirmed", C.green, C.greenBg) })}
      ${deliverToHtml(order)}
      ${invoiceTableHtml(order)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 24px; border-left: 3px solid ${C.brand};">
        <tr><td style="padding: 4px 0 4px 14px; font-size: 13px; color:${C.text};">
          <strong style="color:${C.ink};">Delivery</strong><br/>
          ${deliveryEstimateHtml(order)} Please keep ${money(order.totalAmount)} ready in cash when your parcel arrives.
        </td></tr>
      </table>
      ${button(`${SITE_URL}/dashboard/orderHistory`, "View your order")}
    `,
      { preheader: `Invoice #${id} - total ${money(order.totalAmount)}, cash on delivery.` }
    );
  }

  // canceled
  return buildLayout(
    `
    <p style="margin: 0 0 6px; font-size: 20px; font-weight: 700; color:${C.ink};">Your order has been canceled</p>
    <p style="margin: 0 0 28px;">Hi ${name}, we're sorry - one or more books in your order are currently out of stock, so we weren't able to fulfill it this time. You haven't been charged anything.</p>
    ${invoiceHeaderHtml(order, { title: "Order", badge: statusBadge("Canceled", C.red, C.redBg) })}
    <div style="font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color:${C.muted}; margin-bottom: 4px;">Items in this order</div>
    ${simpleItemListHtml(order)}
    <p style="margin: 20px 0 0;">Many of our books are restocked regularly. You're welcome to browse other titles, or message us and we'll let you know when these are back.</p>
    ${button(BOOKS_URL, "Browse books")}
  `,
    { preheader: `Order #${id} could not be fulfilled. We're sorry for the inconvenience.` }
  );
}

// plain-text copy sent alongside the HTML - some mail apps show it, and
// spam filters trust emails that have one
function buildOrderStatusText(order, status) {
  const name = order.data?.name || "there";
  const id = shortInvoiceId(order);
  const { date } = formatOrderDate(order);
  const lines = (order.cart || []).map((b) => {
    const qty = Number(b.quantity ?? 1) || 1;
    const unit = Number(b.discountPrice ?? b.price ?? 0);
    return `- ${b.name}${b.author ? ` (${b.author})` : ""} x${qty}  ${money(unit * qty)}`;
  });
  const footer = `\nQuestions? +88 01568175528 | info@bookoceanbd.com\nBook Ocean BD - ${SITE_URL}`;
  if (status === "approve") {
    return [
      `Hi ${name},`,
      ``,
      `Your order is confirmed. Invoice #${id} - ${date}`,
      ``,
      ...lines,
      ``,
      `Subtotal: ${money(order.total)}`,
      `Delivery: ${money(order.deliveryCharge)}`,
      `Amount due on delivery (cash): ${money(order.totalAmount)}`,
      ``,
      `Deliver to: ${[order.data?.name, order.data?.phone, order.data?.address, areaLabel(order.data?.area)].filter(Boolean).join(", ")}`,
      ``,
      `View your order: ${SITE_URL}/dashboard/orderHistory`,
      footer,
    ].join("\n");
  }
  return [
    `Hi ${name},`,
    ``,
    `We're sorry - order #${id} has been canceled because one or more books are out of stock. You haven't been charged.`,
    ``,
    ...lines,
    ``,
    `Browse other books: ${BOOKS_URL}`,
    footer,
  ].join("\n");
}

// no 'delivered' entry - no email is sent for that status (see index.js
// /orders/delivery-order/:id)
const SUBJECTS = {
  approve: "Your Book Ocean BD order is confirmed - invoice inside",
  canceled: "Your Book Ocean BD order has been canceled",
};

function buildNewOrderAdminHtml(order) {
  const c = order.data || {};
  const row = (label, value) => `
    <tr>
      <td style="padding: 6px 0; font-size: 13px; color:${C.muted}; width: 120px; vertical-align: top;">${label}</td>
      <td style="padding: 6px 0; font-size: 14px; color:${C.ink};">${value}</td>
    </tr>`;
  return buildLayout(
    `
    <p style="margin: 0 0 6px; font-size: 20px; font-weight: 700; color:${C.ink};">New order received</p>
    <p style="margin: 0 0 28px;">A new order needs your review before it's confirmed.</p>
    ${invoiceHeaderHtml(order, { title: "Order", badge: statusBadge("Pending", "#a16207", "#fef9c3") })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.soft}" style="background:${C.soft}; border:1px solid ${C.line}; border-radius: 6px; margin: 0 0 24px;">
      <tr><td style="padding: 12px 18px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          ${row("Customer", escapeHtml(c.name))}
          ${row("Phone", `<a href="tel:${escapeHtml(c.phone)}" style="color:${C.brand}; text-decoration:none;">${escapeHtml(c.phone)}</a>`)}
          ${row("Email", `<a href="mailto:${escapeHtml(order.email)}" style="color:${C.brand}; text-decoration:none;">${escapeHtml(order.email)}</a>`)}
          ${row("Address", escapeHtml(c.address))}
          ${row("Area", areaLabel(c.area) || "Not specified")}
        </table>
      </td></tr>
    </table>
    ${invoiceTableHtml(order, { dueLabel: "Amount to collect" })}
    ${button(`${SITE_URL}/dashboard/allOrders`, "Review &amp; confirm order")}
  `,
    { preheader: `Order #${shortInvoiceId(order)} from ${c.name || order.email} - ${money(order.totalAmount)}` }
  );
}

function buildPasswordResetHtml(resetLink) {
  return buildLayout(`
    <p style="margin: 0 0 12px; font-size: 20px; font-weight: 700; color:#0f172a;">Reset your password</p>
    <p>We received a request to reset the password for your Book Ocean BD account. Click the button below to choose a new one.</p>
    <p style="text-align: center; margin: 28px 0;">
      <a href="${resetLink}" style="background:#1e293b; color:#ffffff; text-decoration:none; padding:12px 28px; border-radius:6px; font-weight:bold; display:inline-block;">Reset Password</a>
    </p>
    <p style="font-size: 13px; color:#64748b;">This link will expire soon for your security. If you didn't request this, you can safely ignore this email - your password won't be changed.</p>
  `);
}

function buildVerificationHtml(verifyLink) {
  return buildLayout(`
    <p style="margin: 0 0 12px; font-size: 20px; font-weight: 700; color:#0f172a;">Verify your email</p>
    <p>Thanks for creating a Book Ocean BD account! Please confirm this is really your email address by clicking the button below.</p>
    <p style="text-align: center; margin: 28px 0;">
      <a href="${verifyLink}" style="background:#1e293b; color:#ffffff; text-decoration:none; padding:12px 28px; border-radius:6px; font-weight:bold; display:inline-block;">Verify Email Address</a>
    </p>
    <p style="font-size: 13px; color:#64748b;">If you didn't create this account, you can safely ignore this email.</p>
  `);
}

// order: the order document (must have .email, .data.name, .cart, .date,
// .total, .deliveryCharge, .totalAmount, .data.area)
// status: 'approve' | 'canceled' (no email is sent for 'delivered')
async function sendOrderStatusEmail(order, status) {
  if (!isConfigured) return;
  if (!order?.email) {
    console.warn(`[mailer] order ${order?._id} has no customer email on file, skipping notification.`);
    return;
  }
  const subject = SUBJECTS[status];
  if (!subject) {
    console.warn(`[mailer] no email template for status "${status}", skipping.`);
    return;
  }

  await transporter.sendMail({
    from: FROM,
    to: order.email,
    subject,
    html: buildOrderStatusHtml(order, status),
    text: buildOrderStatusText(order, status),
    attachments: LOGO_ATTACHMENT,
  });
}

// adminEmails: array of admin user emails (see index.js POST /orders -
// looked up from usersCollection where role: "admin", not hardcoded, so it
// automatically includes anyone promoted to admin via AllUsers.jsx)
async function sendNewOrderAdminEmail(adminEmails, order) {
  if (!isConfigured) return;
  const recipients = (adminEmails || []).filter(Boolean);
  if (recipients.length === 0) {
    console.warn(`[mailer] no admin emails on file - skipping new-order notification for order ${order?._id}`);
    return;
  }
  await transporter.sendMail({
    from: FROM,
    to: recipients.join(", "),
    subject: `New order received - #${shortInvoiceId(order)}`,
    html: buildNewOrderAdminHtml(order),
    attachments: LOGO_ATTACHMENT,
  });
}

// resetLink: a Firebase password-reset action link, generated server-side via
// firebaseAdminLite.generatePasswordResetLink() (see index.js /auth/forgot-password)
async function sendPasswordResetEmail(toEmail, resetLink) {
  if (!isConfigured) return;
  await transporter.sendMail({
    from: FROM,
    to: toEmail,
    subject: "Reset your Book Ocean BD password",
    html: buildPasswordResetHtml(resetLink),
    attachments: LOGO_ATTACHMENT,
  });
}

// verifyLink: a Firebase email-verification action link, generated
// server-side via firebaseAdminLite.generateEmailVerificationLink()
// (see index.js /auth/send-verification-email)
async function sendVerificationEmail(toEmail, verifyLink) {
  if (!isConfigured) return;
  await transporter.sendMail({
    from: FROM,
    to: toEmail,
    subject: "Verify your email for Book Ocean BD",
    html: buildVerificationHtml(verifyLink),
    attachments: LOGO_ATTACHMENT,
  });
}

// A book someone asked about ("Tell me when it's back") is in stock again.
// Sent only when an admin presses "Email the people waiting" - never on its own.
function buildBackInStockHtml({ name, bookName, bookUrl }) {
  return buildLayout(`
    <p style="margin: 0 0 12px; font-size: 20px; font-weight: 700; color:${C.ink};">Good news: it's back in stock</p>
    <p>Hello ${escapeHtml(name || "there")},</p>
    <p>You asked us to tell you when <strong>${escapeHtml(bookName)}</strong> was back. It's in stock now, while copies last.</p>
    ${button(bookUrl, "View the book")}
    <p style="font-size: 13px; color:${C.muted};">Cash on delivery across Bangladesh. You're getting this one-time email because you asked to be told about this book.</p>
  `, { preheader: `${bookName} is back in stock` });
}

async function sendBackInStockEmail(toEmail, { name, bookName, bookUrl }) {
  if (!isConfigured) return false;
  await transporter.sendMail({
    from: FROM,
    to: toEmail,
    subject: `Back in stock: ${String(bookName).slice(0, 80)}`,
    html: buildBackInStockHtml({ name, bookName, bookUrl }),
    text: `Hello ${name || "there"},\n\n${bookName} is back in stock: ${bookUrl}\n\nBook Ocean BD`,
    attachments: LOGO_ATTACHMENT,
  });
  return true;
}

module.exports = { sendOrderStatusEmail, sendNewOrderAdminEmail, sendPasswordResetEmail, sendVerificationEmail, shortInvoiceId, sendBackInStockEmail, isEmailConfigured: isConfigured, SITE_URL };
